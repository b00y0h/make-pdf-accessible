import { Container } from 'mpa-marketing';

export const Default = () => (
  <div className="bg-surface">
    <Container className="border-x border-dashed border-line py-16">
      <h2 className="text-[1.875rem] leading-tight sm:text-title">
        Title II document accessibility resources
      </h2>
      <p className="mt-4 max-w-copy text-lede text-muted">
        Guides for the people who own the PDFs at cities, counties, school
        districts and public colleges. Each one cites the rule text and says
        what it does not settle.
      </p>
    </Container>
  </div>
);

export const TwelveColumnGrid = () => (
  <Container className="grid gap-16 py-16 lg:grid-cols-12 lg:gap-12 lg:py-24">
    <section className="lg:col-span-7">
      <h2 className="text-[1.875rem] leading-tight sm:text-title">
        Four weeks, one domain
      </h2>
      <ol className="mt-8 border-t border-line">
        {[
          ['Week 1', 'Crawl the domain and inventory every PDF.'],
          ['Week 2', 'Triage: archive, exception, fix or convert.'],
          ['Week 3', 'Remediate and check by hand.'],
          ['Week 4', 'Publish back and hand over the evidence pack.'],
        ].map(([when, text]) => (
          <li
            key={when}
            className="grid gap-1 border-b border-line py-5 sm:grid-cols-[9rem_1fr] sm:gap-6"
          >
            <span className="font-semibold">{when}</span>
            <span className="text-muted">{text}</span>
          </li>
        ))}
      </ol>
    </section>
    <aside className="lg:col-span-5">
      <div className="rounded-sm border border-line bg-surface p-6">
        <h2 className="font-display text-xl font-medium">What you get</h2>
        <p className="mt-2 text-muted">
          A counted backlog, a decision for each document and a dated record
          your counsel can review.
        </p>
      </div>
    </aside>
  </Container>
);
