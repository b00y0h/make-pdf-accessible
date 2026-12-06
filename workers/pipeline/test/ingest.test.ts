import { describe, expect, it } from 'vitest';
import { isPdf, looksEncrypted } from '../src/api.ts';
import { errorCodeOf, errorMessageOf } from '../src/pipeline.ts';
import { documentStatusFor } from '../src/store.ts';

const bytes = (text: string) => new TextEncoder().encode(text);

describe('ingest checks', () => {
  it('recognises a PDF header', () => {
    expect(isPdf(bytes('%PDF-1.7\n...'))).toBe(true);
    expect(isPdf(bytes('hello'))).toBe(false);
  });

  it('spots an encryption dictionary in the trailer', () => {
    expect(
      looksEncrypted(bytes('%PDF-1.7 trailer << /Root 1 0 R /Encrypt 9 0 R >>'))
    ).toBe(true);
    expect(looksEncrypted(bytes('%PDF-1.7 trailer << /Root 1 0 R >>'))).toBe(
      false
    );
  });
});

describe('step errors', () => {
  it("reads the error code with or without the runtime's name prefix", () => {
    expect(errorCodeOf(new Error('FAULT_INJECTED: page 2'))).toBe(
      'FAULT_INJECTED'
    );
    expect(errorCodeOf(new Error('StepError: FAULT_INJECTED: page 2'))).toBe(
      'FAULT_INJECTED'
    );
    expect(errorMessageOf(new Error('StepError: FAULT_INJECTED: page 2'))).toBe(
      'page 2'
    );
    expect(errorCodeOf(new Error('socket hang up'))).toBe('STEP_FAILED');
  });

  it('maps job outcomes to document statuses', () => {
    expect(documentStatusFor('completed')).toBe('remediated');
    expect(documentStatusFor('partial')).toBe('partial');
    expect(documentStatusFor('failed')).toBe('failed');
  });
});
