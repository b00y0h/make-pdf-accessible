import { describe, expect, it } from 'vitest';
import {
  DEAD_INSTANCE,
  instanceStatus,
  stalledMessage,
} from '../src/stalled.ts';
import type { Env } from '../src/env.ts';

const remediate = (
  get: (id: string) => Promise<{ status: () => Promise<unknown> }>
) => ({ REMEDIATE: { get } }) as unknown as Pick<Env, 'REMEDIATE'>;

describe('stalled jobs', () => {
  it('treats only a stopped or missing instance as dead', () => {
    for (const s of ['errored', 'terminated', 'unknown']) {
      expect(DEAD_INSTANCE.has(s)).toBe(true);
    }
    for (const s of [
      'queued',
      'running',
      'paused',
      'waiting',
      'waitingForPause',
      'complete',
    ]) {
      expect(DEAD_INSTANCE.has(s)).toBe(false);
    }
  });

  it('reports a missing instance as unknown', async () => {
    const env = remediate(async () => {
      throw new Error('instance.not_found');
    });
    expect(await instanceStatus(env, 'x')).toEqual({ status: 'unknown' });
  });

  it('passes the instance error on', async () => {
    const env = remediate(async () => ({
      status: async () => ({
        status: 'errored',
        error: {
          name: 'Error',
          message: 'Too many API requests by single Worker invocation',
        },
      }),
    }));
    const { status, error } = await instanceStatus(env, 'x');
    expect(status).toBe('errored');
    expect(stalledMessage(status, error)).toBe(
      'The job stopped because its Workflow instance errored (Error: Too many API requests by single Worker invocation).'
    );
    expect(stalledMessage('unknown')).toMatch(/no longer exists/);
  });
});
