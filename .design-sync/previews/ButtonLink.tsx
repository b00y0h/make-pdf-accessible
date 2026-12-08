import { ButtonLink } from 'mpa-marketing';

export const Primary = () => (
  <ButtonLink href="/free-report/">Get a free inventory of your site</ButtonLink>
);

export const Secondary = () => (
  <ButtonLink href="/product/" variant="secondary">
    See how it works
  </ButtonLink>
);

export const HeroActions = () => (
  <div className="flex flex-wrap gap-3">
    <ButtonLink href="/free-report/">Get a free inventory of your site</ButtonLink>
    <ButtonLink href="/product/" variant="secondary">
      See how it works
    </ButtonLink>
  </div>
);

export const FullWidthInPlanCard = () => (
  <div className="grid max-w-xl gap-6 sm:grid-cols-2">
    <div className="rounded-sm border border-line bg-bg p-6">
      <h3 className="font-display text-xl font-medium">Starter</h3>
      <p className="mt-2 text-muted">One site, up to 2,000 documents a year.</p>
      <ButtonLink href="/pilot/" variant="secondary" className="mt-6 w-full">
        Request a pilot
      </ButtonLink>
    </div>
    <div className="rounded-sm border border-ink bg-bg p-6">
      <h3 className="font-display text-xl font-medium">Institution</h3>
      <p className="mt-2 text-muted">Every campus site, with the evidence pack.</p>
      <ButtonLink href="/pilot/" className="mt-6 w-full">
        Request a pilot
      </ButtonLink>
    </div>
  </div>
);
