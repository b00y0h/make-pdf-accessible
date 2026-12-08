import { Wordmark } from 'mpa-marketing';

export const Default = () => <Wordmark />;

export const OnSurface = () => (
  <div className="bg-surface px-6 py-5">
    <Wordmark />
  </div>
);

export const InHeaderBar = () => (
  <div className="flex w-[720px] items-center justify-between border-b border-line px-6 py-4">
    <Wordmark />
    <span className="text-[0.9375rem] text-muted">
      Every document on your site, made accessible, with proof.
    </span>
  </div>
);
