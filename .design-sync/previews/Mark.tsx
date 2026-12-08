import { Mark } from 'mpa-marketing';

export const Default = () => (
  <span className="text-ink">
    <Mark />
  </span>
);

export const Sizes = () => (
  <div className="flex items-end gap-6 text-ink">
    <Mark className="h-5 w-5" />
    <Mark />
    <Mark className="h-24 w-24" />
  </div>
);

export const InFooter = () => (
  <div className="bg-surface p-6 text-ink">
    <p className="flex items-center gap-2.5 font-display text-[1.3125rem] font-semibold">
      <Mark />
      Make PDF Accessible
    </p>
    <p className="mt-4 max-w-sm text-muted">
      Every document on your site, made accessible, with proof.
    </p>
  </div>
);
