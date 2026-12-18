const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Whole days from `now` until the ISO date (UTC midnight). Negative when the date has passed. */
export function daysUntil(isoDate: string, now: Date = new Date()): number {
  const target = Date.parse(`${isoDate}T00:00:00Z`);
  return Math.ceil((target - now.getTime()) / MS_PER_DAY);
}

export function formatLongDate(isoDate: string): string {
  return new Date(`${isoDate}T00:00:00Z`).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

/**
 * Documents a week needed to finish `documents` by `isoDate`, rounded up. Null once the date
 * has passed or when there is nothing to do.
 */
export function weeklyPace(
  documents: number,
  isoDate: string,
  now: Date = new Date()
): { weeks: number; perWeek: number } | null {
  const days = daysUntil(isoDate, now);
  if (days <= 0 || !Number.isFinite(documents) || documents <= 0) return null;
  const weeks = Math.max(1, Math.floor(days / 7));
  return { weeks, perWeek: Math.ceil(documents / weeks) };
}
