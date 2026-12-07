// Unit tests for src/lib/calculator.ts, the math behind PricingCalculator on /pricing/.
// Node strips the TypeScript types itself (`node --experimental-strip-types`), so this imports
// the shipped module, not a copy.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { estimate } from '../../src/lib/calculator.ts';
import { CALCULATOR_RATES } from '../../src/content/site.ts';

// Rates chosen so every term is distinguishable in the result.
const RATES = {
  automatedLow: 1,
  automatedHigh: 10,
  verifiedFlagged: 100,
  manualLow: 1000,
  manualHigh: 10000,
};

// Floating point products like 8000 * 0.95 need not be exact; the UI rounds to whole dollars.
function assertClose(actual, expected, label) {
  assert.ok(
    Math.abs(actual - expected) < 1e-6,
    `${label}: expected ${expected}, got ${actual}`
  );
}

function assertEstimate(actual, expected) {
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort());
  for (const key of Object.keys(expected)) {
    assertClose(actual[key], expected[key], key);
  }
}

const money = (value) =>
  value.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 0,
  });

describe('estimate()', () => {
  test('0 pages costs nothing on either side', () => {
    assertEstimate(estimate(0, 20, CALCULATOR_RATES), {
      verifiedPages: 0,
      automatedPages: 0,
      low: 0,
      high: 0,
      manualLow: 0,
      manualHigh: 0,
    });
  });

  test('10 000 pages at 20 % verified matches the /pricing/ default output', () => {
    const result = estimate(10000, 20, CALCULATOR_RATES);
    assertEstimate(result, {
      verifiedPages: 2000,
      automatedPages: 8000,
      low: 11400,
      high: 14600,
      manualLow: 25000,
      manualHigh: 120000,
    });
    // The strings the page renders for the default inputs.
    assert.equal(
      `${money(result.low)} to ${money(result.high)}`,
      '$11,400 to $14,600'
    );
    assert.equal(
      `${money(result.manualLow)} to ${money(result.manualHigh)}`,
      '$25,000 to $120,000'
    );
  });

  test('100 % verified sends every page to review at the verified rate', () => {
    assertEstimate(estimate(10000, 100, CALCULATOR_RATES), {
      verifiedPages: 10000,
      automatedPages: 0,
      low: 35000,
      high: 35000,
      manualLow: 25000,
      manualHigh: 120000,
    });
  });

  test('each rate feeds only its own term', () => {
    // 10 pages, 30 % verified: 3 verified, 7 automated.
    assertEstimate(estimate(10, 30, RATES), {
      verifiedPages: 3,
      automatedPages: 7,
      low: 7 * 1 + 3 * 100,
      high: 7 * 10 + 3 * 100,
      manualLow: 10 * 1000,
      manualHigh: 10 * 10000,
    });
  });

  test('verified pages round to the nearest page, half up', () => {
    // 3 pages at 50 % is 1.5 verified pages: Math.round gives 2 (floor would give 1).
    const half = estimate(3, 50, RATES);
    assert.equal(half.verifiedPages, 2);
    assert.equal(half.automatedPages, 1);
    // 3 pages at 10 % is 0.3 verified pages: Math.round gives 0 (ceil would give 1).
    const small = estimate(3, 10, RATES);
    assert.equal(small.verifiedPages, 0);
    assert.equal(small.automatedPages, 3);
    // 3 pages at 25 % is 0.75: rounds up to 1.
    assert.equal(estimate(3, 25, RATES).verifiedPages, 1);
  });

  test('automated and verified pages always add up to the total', () => {
    for (const pages of [0, 1, 7, 99, 1234, 10000]) {
      for (let share = 0; share <= 100; share += 5) {
        const { verifiedPages, automatedPages } = estimate(pages, share, RATES);
        assert.equal(
          verifiedPages + automatedPages,
          pages,
          `${pages} @ ${share}%`
        );
      }
    }
  });
});
