import { DeadlineTimeline, Section, SolutionPage } from 'mpa-marketing';

export const HigherEd = () => (
  <SolutionPage
    title="Every document across campus, counted, fixed and on the record."
    lede="Department sites, library collections, research PDFs and every course in the LMS. One inventory across all of it, a triage plan the CIO can fund, and an evidence pack for each document that your general counsel can review, signed at launch."
    challenges={[
      {
        title: 'Nobody knows the size of the backlog',
        text: 'Documents sit on hundreds of department sites, in CMS media libraries and inside courses. Without a count there is no budget, and without a budget there is no plan.',
      },
      {
        title: 'Course content is the largest pile',
        text: 'Syllabi, readings and slides are uploaded by faculty every term. Fixing them once is not enough, because next term brings more.',
      },
      {
        title: 'Per-page quotes add up fast',
        text: 'Universities report paying vendors $2.50 to $12.00 per page for manual remediation. At campus scale that becomes a number no department can absorb.',
      },
      {
        title: 'Proof is what you will be asked for',
        text: 'If a complaint arrives, the question is what you did about each document and when. A tagging tool’s log does not answer it.',
      },
    ]}
    outcomes={[
      {
        title: 'One inventory for every site and course',
        text: 'A polite crawler for public sites and the WordPress plugin for media libraries, with a Drupal module and an LTI 1.3 tool for Canvas, Blackboard, D2L and Moodle planned.',
      },
      {
        title: 'A plan you can fund',
        text: 'Each document gets a decision (delete, archive, convert to HTML, remediate as PDF, or send to review) with the rule that produced it and a price.',
      },
      {
        title: 'Course files fixed where faculty work',
        text: 'The planned LTI tool will list a course’s files, remediate on request and link the accessible version back into the course.',
      },
      {
        title: 'Evidence for each document',
        text: 'Validator output, per-element checks, reviewer sign-off and tool versions. At launch, signed and retained for the period you choose.',
      },
    ]}
    start={{
      title: 'Where universities start',
      text: (
        <>
          With the free website report, then a 30-day pilot on one domain. The
          Campus plan ($30,000 per year) covers every domain at one institution;
          the Enterprise plan serves multi-campus systems.{' '}
          <a href="/pricing/" className="text-link">
            See all prices
          </a>
          .
        </>
      ),
    }}
  >
    <Section
      id="dates"
      title="The dates that apply"
      lede="Public colleges and universities fall under ADA Title II. Private institutions that receive federal funds are covered by Section 504. Which date applies to you is a question for counsel; these are the published dates."
      layout="split"
    >
      <DeadlineTimeline />
    </Section>
  </SolutionPage>
);
