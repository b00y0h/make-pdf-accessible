'use client';

import { useEffect, useId, useState } from 'react';
import { FormField, inputClass } from '@/components/FormField';
import { DEADLINES } from '@/content/site';
import { formatLongDate, weeklyPace } from '@/lib/dates';

// How many documents a week it takes to clear a backlog by a Title II date. The answer renders
// on the client (it depends on today) in a polite live region; nothing moves on its own.
const OPTIONS = [DEADLINES.titleIILarge, DEADLINES.titleIISmall] as const;

export function BacklogPace() {
  const countId = useId();
  const dateId = useId();
  const [count, setCount] = useState('500');
  const [date, setDate] = useState<string>(OPTIONS[0].date);
  const [now, setNow] = useState<Date | null>(null);

  useEffect(() => setNow(new Date()), []);

  const documents = Number.parseInt(count.replace(/[,\s]/g, ''), 10);
  const pace = now ? weeklyPace(documents, date, now) : null;

  return (
    <form
      className="not-prose grid max-w-copy gap-5 rounded border border-line bg-surface p-6"
      onSubmit={(event) => event.preventDefault()}
    >
      <FormField id={countId} label="PDFs that need work">
        <input
          id={countId}
          className={inputClass}
          inputMode="numeric"
          autoComplete="off"
          value={count}
          onChange={(event) => setCount(event.target.value)}
        />
      </FormField>
      <FormField id={dateId} label="Your deadline">
        <select
          id={dateId}
          className={inputClass}
          value={date}
          onChange={(event) => setDate(event.target.value)}
        >
          {OPTIONS.map((option) => (
            <option key={option.date} value={option.date}>
              {formatLongDate(option.date)}: {option.label}
            </option>
          ))}
        </select>
      </FormField>
      <p aria-live="polite" className="min-h-[3rem] text-lg">
        {now === null
          ? ''
          : pace
            ? `${pace.perWeek.toLocaleString('en-US')} documents a week for the ${pace.weeks.toLocaleString('en-US')} weeks left.`
            : Number.isFinite(documents) && documents > 0
              ? 'That date has passed. Start with the documents people use most.'
              : 'Enter how many PDFs need work.'}
      </p>
    </form>
  );
}
