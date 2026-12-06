// The pricing calculator's math, kept apart from the component so node:test can import it.
// Erasable TypeScript only and no `@/` imports: tests/unit/calculator.test.mjs loads this file
// with `node --experimental-strip-types`.

export type CalculatorRates = {
  readonly automatedLow: number;
  readonly automatedHigh: number;
  readonly verifiedFlagged: number;
  readonly manualLow: number;
  readonly manualHigh: number;
};

export type Estimate = {
  low: number;
  high: number;
  manualLow: number;
  manualHigh: number;
  verifiedPages: number;
  automatedPages: number;
};

// `verifiedShare` is a percentage (0 to 100). Verified pages round to the nearest whole page;
// the rest are automated. Dollar amounts are not rounded here: the UI formats them.
export function estimate(
  pages: number,
  verifiedShare: number,
  rates: CalculatorRates
): Estimate {
  const verifiedPages = Math.round((pages * verifiedShare) / 100);
  const automatedPages = pages - verifiedPages;
  return {
    low:
      automatedPages * rates.automatedLow +
      verifiedPages * rates.verifiedFlagged,
    high:
      automatedPages * rates.automatedHigh +
      verifiedPages * rates.verifiedFlagged,
    manualLow: pages * rates.manualLow,
    manualHigh: pages * rates.manualHigh,
    verifiedPages,
    automatedPages,
  };
}
