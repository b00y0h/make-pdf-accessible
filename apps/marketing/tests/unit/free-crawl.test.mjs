// The free report starts a real crawl (and offers an account to watch it) only where the app
// is live: the same origin as checkout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freeCrawlBase } from '../../src/content/site.ts';

test('without an app URL the form only requests the report', () => {
  assert.equal(freeCrawlBase(''), '');
});

test('with one it posts to the pipeline Worker, without a trailing slash', () => {
  assert.equal(freeCrawlBase('https://app.example//'), 'https://app.example');
});
