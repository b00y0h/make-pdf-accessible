import { describe, expect, it } from 'vitest';
import {
  isRestartError,
  resendable,
  restartReason,
  throughRestarts,
} from '../src/restarts.ts';

const draining = () =>
  new Response(
    JSON.stringify({ error_code: 'DRAINING', message: 'shutting down' }),
    {
      status: 503,
    }
  );
const ok = () => new Response('{"ok":true}', { status: 200 });

/** A clock that moves only when the code under test sleeps. */
function fakeClock() {
  let t = 0;
  const waits: number[] = [];
  return {
    waits,
    now: () => t,
    sleep: async (ms: number) => {
      waits.push(ms);
      t += ms;
    },
  };
}

describe('restartReason', () => {
  it('knows a draining server and the Container library answers', async () => {
    expect(await restartReason(draining())).toContain('DRAINING');
    for (const text of [
      'There is no Container instance available at this time.',
      'Container suddenly disconnected, try again',
      'Failed to start container: boom',
    ]) {
      expect(
        await restartReason(
          new Response(text, { status: text.startsWith('There') ? 503 : 500 })
        )
      ).not.toBeNull();
    }
  });

  it('leaves real failures alone and keeps the body readable', async () => {
    const failed = new Response('{"error_code":"INTERNAL","message":"x"}', {
      status: 500,
    });
    expect(await restartReason(failed)).toBeNull();
    expect(await failed.json()).toEqual({
      error_code: 'INTERNAL',
      message: 'x',
    });
    expect(
      await restartReason(
        new Response('{"error_code":"DRAINING"}', { status: 422 })
      )
    ).toBeNull();
  });
});

describe('isRestartError', () => {
  it('matches a Durable Object reset by a deploy and a lost connection', () => {
    expect(
      isRestartError(
        new Error('Durable Object reset because its code was updated.')
      )
    ).toBe(true);
    expect(isRestartError(new Error('Network connection lost.'))).toBe(true);
    expect(
      isRestartError(new Error('no crawler: set CRAWLER_URL or CRAWLER'))
    ).toBe(false);
  });
});

describe('throughRestarts', () => {
  it('waits out a deploy and returns the answer from the new instance', async () => {
    const clock = fakeClock();
    const answers = [draining(), draining(), ok()];
    const response = await throughRestarts(async () => answers.shift()!, {
      budgetMs: 60_000,
      ...clock,
    });
    expect(response.status).toBe(200);
    expect(clock.waits).toEqual([2_000, 4_000]);
  });

  it('retries a thrown Durable Object reset', async () => {
    const clock = fakeClock();
    let calls = 0;
    const response = await throughRestarts(
      async () => {
        calls += 1;
        if (calls === 1)
          throw new Error('Durable Object reset because its code was updated.');
        return ok();
      },
      { budgetMs: 60_000, ...clock }
    );
    expect(response.status).toBe(200);
    expect(calls).toBe(2);
  });

  it('caps each wait at 30 seconds and hands over once the budget is spent', async () => {
    const clock = fakeClock();
    const response = await throughRestarts(async () => draining(), {
      budgetMs: 120_000,
      ...clock,
    });
    expect(response.status).toBe(503);
    expect(clock.waits).toEqual([
      2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000,
    ]);
    expect(clock.now()).toBeLessThanOrEqual(120_000);
  });

  it('returns a real failure at once', async () => {
    const clock = fakeClock();
    const response = await throughRestarts(
      async () => new Response('{"error_code":"INTERNAL"}', { status: 500 }),
      { budgetMs: 60_000, ...clock }
    );
    expect(response.status).toBe(500);
    expect(clock.waits).toEqual([]);
    await expect(
      throughRestarts(
        async () => {
          throw new Error('boom');
        },
        { budgetMs: 60_000, ...clock }
      )
    ).rejects.toThrow('boom');
  });
});

describe('resendable', () => {
  it('copies bytes for each send', async () => {
    const bytes = new TextEncoder().encode('%PDF').buffer as ArrayBuffer;
    const fresh = resendable({ method: 'POST', body: bytes });
    const first = fresh();
    const second = fresh();
    expect(first.body).not.toBe(second.body);
    expect(await new Response(second.body).text()).toBe('%PDF');
  });

  it('refuses a stream, which could be read only once', () => {
    expect(() => resendable({ body: new ReadableStream() })).toThrow(
      /streamed body/
    );
  });
});
