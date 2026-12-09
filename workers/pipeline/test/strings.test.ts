import { describe, expect, it } from 'vitest';
import { trimTrailingSlashes } from '../src/strings.ts';

describe('trimTrailingSlashes', () => {
  it.each([
    ['https://a.example/', 'https://a.example'],
    ['https://a.example///', 'https://a.example'],
    ['https://a.example/x', 'https://a.example/x'],
    ['/', ''],
    ['', ''],
  ])('%s -> %s', (input, output) => {
    expect(trimTrailingSlashes(input)).toBe(output);
  });

  it('is fast on many slashes', () => {
    const input = `a${'/'.repeat(100_000)}b${'/'.repeat(100_000)}`;
    expect(trimTrailingSlashes(input)).toBe(`a${'/'.repeat(100_000)}b`);
  });
});
