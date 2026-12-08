import type { Metadata } from 'next';
import Link from 'next/link';
import { DeadlineTimeline } from '@/components/DeadlineTimeline';
import { Section } from '@/components/Section';
import { SolutionPage } from '@/components/SolutionPage';
import { articleHref } from '@/content/articles';
import { DEADLINES, PLANS } from '@/content/site';
import { formatLongDate } from '@/lib/dates';

export const metadata: Metadata = {
  title: 'School district PDFs and ADA Title II',
  description:
    'Find every PDF on your district and school websites, decide what ADA Title II requires for each, and fix what families use. Start with a free report.',
  alternates: { canonical: '/solutions/k12/' },
};

const starter = PLANS.find((plan) => plan.id === 'starter');
const team = PLANS.find((plan) => plan.id === 'team');

export default function K12Page() {
  return (
    <SolutionPage
      title="ADA Title II covers your district website, and most of it is PDFs."
      lede="Board packets, the student handbook, registration forms and lunch menus sit on every school's site, posted by whoever had access. The free website report counts the PDFs linked from your public sites, with page counts, so you know the size of the job before you budget for it."
      challenges={[
        {
          title: 'Every school posts its own files',
          text: 'District, school, department and athletics pages all link PDFs, often through different site editors, and nobody has the full list.',
        },
        {
          title: 'The documents families need most are PDFs',
          text: 'Enrollment and registration forms, handbooks, menus, calendars, transportation notices and board policies are usually posted as PDF or scanned images.',
        },
        {
          title: 'Files come from many systems',
          text: 'Board packets come out of a board-management system such as BoardDocs or Simbli, flyers from a flyer service, and school pages from different site editors. Anything posted after your compliance date has to conform, including files a vendor publishes for you.',
        },
        {
          title: 'Whoever had access posted it',
          text: 'Building secretaries, coaches and department heads upload files. The communications office owns the site but rarely knows what is on it.',
        },
      ]}
      outcomes={[
        {
          title: 'A list of every file',
          text: 'The free website report lists every PDF linked from your public sites, with page counts. The full inventory adds the pages that link to each file, so you can see which school or department owns what.',
        },
        {
          title: 'A recommendation for each file',
          text: 'Triage recommends, for each document, whether to remove, archive, treat as exempt, convert to a web page or fix it, citing the rule. It records the decision your staff confirm, and why.',
        },
        {
          title: 'Families’ forms first',
          text: 'Forms, handbooks and policies people rely on now go to the front of the queue. Flyers for past events posted before your date can often be archived or removed instead.',
        },
        {
          title: 'New uploads checked',
          text: 'Scheduled re-crawls flag new files that need attention, so the backlog does not come back after your date.',
        },
      ]}
      start={{
        title: 'Where districts start',
        text: (
          <>
            With the free website report. The Starter plan ({starter?.price}{' '}
            {starter?.cadence}) fits a small district, and Team ({team?.price}{' '}
            {team?.cadence}) a mid-size one. Large districts use Campus or
            Enterprise.{' '}
            <Link href="/pricing/" className="text-link">
              See all prices
            </Link>
            .
          </>
        ),
      }}
    >
      <Section
        id="dates"
        title="When is your school district's ADA Title II deadline?"
        lede={`${formatLongDate(DEADLINES.titleIILarge.date)} if your district's population is 50,000 or more, otherwise ${formatLongDate(DEADLINES.titleIISmall.date)}. Independent districts use the Census Bureau's Small Area Income and Poverty Estimates; a district run by a city or county uses that government's population. Confirm with counsel.`}
        layout="split"
      >
        <DeadlineTimeline />
      </Section>

      <Section
        id="guides"
        title="K-12 PDF accessibility guides"
        lede="Plain explanations of the rule, with the regulation cited."
        tone="surface"
        layout="split"
      >
        <ul className="grid gap-4">
          <li>
            <Link
              href={articleHref('title-ii-pdf-requirements')}
              className="text-link font-semibold"
            >
              ADA Title II accessibility requirements for PDFs
            </Link>
            <p className="mt-1 text-muted">
              The standard, the deadlines, and what a compliant PDF needs.
            </p>
          </li>
          <li>
            <Link
              href={articleHref('title-ii-exceptions')}
              className="text-link font-semibold"
            >
              Title II exceptions: which PDFs are exempt
            </Link>
            <p className="mt-1 text-muted">
              A six-question check for old flyers, archives and handbooks.
            </p>
          </li>
        </ul>
      </Section>
    </SolutionPage>
  );
}
