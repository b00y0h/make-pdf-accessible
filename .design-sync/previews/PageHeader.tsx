import { PageHeader, ButtonLink } from 'mpa-marketing';

export const Default = () => (
  <PageHeader
    title="Request a pilot"
    lede="Thirty days, one domain, agreed success criteria. The fee ($5,000 to $15,000 depending on size) is credited to a plan signed within 90 days."
  />
);

export const LongTitle = () => (
  <PageHeader
    title="Title II document accessibility resources"
    lede="Guides for the people who own the PDFs at cities, counties, school districts and public colleges. Each one cites the rule text and says what it does not settle."
  />
);

export const WithActions = () => (
  <PageHeader
    title="How it works"
    lede="Six stages, one system of record. Each stage is useful on its own; together they take an institution from an unknown backlog to a defensible position and keep it there."
  >
    <div className="flex flex-wrap gap-3">
      <ButtonLink href="/pilot/">Request a pilot</ButtonLink>
      <ButtonLink href="/free-report/" variant="secondary">
        Get a free inventory of your site
      </ButtonLink>
    </div>
  </PageHeader>
);

export const TitleOnly = () => <PageHeader title="Security" />;
