import { ProcurementTable, Section } from 'mpa-marketing';

export const Default = () => (
  <Section
    id="procurement"
    title="Ready for your procurement office"
    lede="What security and accessibility reviewers ask for, with its status today. We say what is not done yet."
    tone="surface"
    layout="split"
  >
    <ProcurementTable />
  </Section>
);
