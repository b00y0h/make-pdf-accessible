import { describe, expect, it } from 'vitest';
import { ensureOk } from '../src/pipeline.ts';

describe('ensureOk', () => {
  it('keeps the service error code and message', async () => {
    const response = new Response(
      JSON.stringify({
        error_code: 'INTERNAL',
        message: '/crawl-batch failed',
      }),
      { status: 500 }
    );
    await expect(ensureOk(response, 'crawl batch')).rejects.toThrow(
      'INTERNAL: /crawl-batch failed'
    );
  });

  it('says what a non-JSON answer was, such as a Container that died', async () => {
    const response = new Response(
      'Container suddenly disconnected, try again',
      {
        status: 500,
      }
    );
    await expect(ensureOk(response, 'crawl batch')).rejects.toThrow(
      'HTTP_500: crawl batch failed with 500: Container suddenly disconnected, try again'
    );
  });
});
