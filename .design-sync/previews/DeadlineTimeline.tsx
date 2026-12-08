import { DeadlineTimeline, Section } from 'mpa-marketing';

export const Default = () => (
  <Section
    id="deadlines"
    title="The dates that apply"
    lede="Public colleges and universities fall under ADA Title II. Private institutions that receive federal funds are covered by Section 504. Which date applies to you is a question for counsel; these are the published dates."
    layout="split"
  >
    <DeadlineTimeline />
  </Section>
);
