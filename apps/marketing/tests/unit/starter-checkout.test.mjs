// The Starter button goes to self-serve checkout only where the build takes payments.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { starterCheckoutHref } from '../../src/content/site.ts';

test('without a checkout URL the Starter button asks for a pilot', () => {
  assert.equal(starterCheckoutHref(''), '/pilot/');
});

test('with one it starts monthly Starter checkout on the pipeline Worker', () => {
  assert.equal(
    starterCheckoutHref('https://pipeline.example/'),
    'https://pipeline.example/v1/billing/start?plan=starter&interval=month'
  );
});
