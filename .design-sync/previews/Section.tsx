import { Section } from 'mpa-marketing';

export const Stacked = () => (
  <Section
    id="audiences"
    title="Built for the offices that answer for every document"
    lede="The web team publishes, the accessibility office sets policy, counsel signs off. Each gets what it needs from one record."
  >
    <ul className="grid gap-6 border-t border-ink pt-6 sm:grid-cols-3">
      <li>
        <h3 className="font-display text-xl font-medium">Web teams</h3>
        <p className="mt-2 text-muted">Fix the backlog without rebuilding the site.</p>
      </li>
      <li>
        <h3 className="font-display text-xl font-medium">Accessibility offices</h3>
        <p className="mt-2 text-muted">Set the standard once and see every exception.</p>
      </li>
      <li>
        <h3 className="font-display text-xl font-medium">Counsel</h3>
        <p className="mt-2 text-muted">A dated record for each document you publish.</p>
      </li>
    </ul>
  </Section>
);

export const SplitOnSurface = () => (
  <Section
    id="loop"
    title="The whole job, not just tagging"
    lede="Automated tagging is a commodity. The work institutions cannot buy anywhere else is the loop around it."
    tone="surface"
    layout="split"
  >
    <ol className="grid gap-x-12 sm:grid-cols-2">
      {['Find every PDF', 'Fix and tag', 'Check by hand', 'Keep the record'].map((name, i) => (
        <li key={name} className="grid grid-cols-[2.75rem_1fr] gap-x-3 border-t border-line py-7">
          <span aria-hidden="true" className="font-display text-[2.25rem] font-medium leading-none text-accent tabular-nums">
            {i + 1}
          </span>
          <h3 className="text-[1.3125rem] font-semibold leading-snug">{name}</h3>
        </li>
      ))}
    </ol>
  </Section>
);
