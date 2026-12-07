import { describe, expect, it } from 'vitest';
import { fontsFrom } from '../src/pipeline.ts';

describe('fontsFrom', () => {
  it('reads the merge response font headers', () => {
    const response = new Response('', {
      headers: {
        'x-fonts-substituted':
          'Helvetica=LiberationSans,Arial%2CBold=LiberationSans-Bold',
        'x-fonts-unembedded': 'Calibri,Symbol',
      },
    });
    expect(fontsFrom(response)).toEqual({
      substituted: [
        { original: 'Helvetica', substitute: 'LiberationSans' },
        { original: 'Arial,Bold', substitute: 'LiberationSans-Bold' },
      ],
      unembedded: ['Calibri', 'Symbol'],
    });
  });

  it('is empty when the engine reports nothing', () => {
    expect(fontsFrom(new Response(''))).toEqual({
      substituted: [],
      unembedded: [],
    });
  });
});
