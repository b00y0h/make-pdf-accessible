/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';
import { receiverUrlFor } from '@/lib/integrations';

describe('receiverUrlFor', () => {
  it('points at each plugin webhook route', () => {
    expect(receiverUrlFor('wordpress', 'https://www.example.edu/')).toBe(
      'https://www.example.edu/wp-json/make-pdf-accessible/v1/webhook'
    );
    expect(receiverUrlFor('drupal', 'https://cms.example.edu')).toBe(
      'https://cms.example.edu/mpa-accessible-docs/webhook'
    );
    expect(receiverUrlFor('api', 'client-1')).toBe('');
  });
});
