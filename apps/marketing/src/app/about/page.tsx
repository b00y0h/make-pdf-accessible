import type { Metadata } from 'next';
import Link from 'next/link';
import { ButtonLink } from '@/components/Button';
import { PageHeader } from '@/components/PageHeader';
import { Section } from '@/components/Section';
import { SITE } from '@/content/site';

export const metadata: Metadata = {
  title: 'About',
  description:
    'Why we built Make PDF Accessible, how we work, and how to reach us.',
  alternates: { canonical: '/about/' },
};

const PRINCIPLES = [
  {
    title: 'Evidence over claims',
    text: 'We never tell you a document is compliant because software said so. Every document gets a validator report, element-level checks and, where a person reviewed it, their sign-off, signed so nobody can change it later.',
  },
  {
    title: 'The whole job, not just tagging',
    text: 'Tagging one file is the easy part. The work is finding every PDF on your sites, deciding which ones the rule covers, fixing or converting them, and putting them back where people find them.',
  },
  {
    title: 'People where software is unsure',
    text: 'Anything our checks score low, such as a picture description, a table header or a reading order, goes to a reviewer instead of shipping quietly.',
  },
  {
    title: 'Honest about what is not done',
    text: 'Our trust center states the status of every review procurement asks about, including the ones still in progress. Our accuracy figures leave out the documents the engine was built on.',
  },
];

export default function AboutPage() {
  return (
    <>
      <PageHeader
        title="About us"
        lede="Public colleges, school districts, cities and counties have years of PDFs on their sites, and the ADA Title II rule now asks that they meet WCAG 2.1 AA. We make that backlog finite: every document found, a decision for each, the ones that matter fixed, and a record of all of it."
      />

      <Section id="principles" title="How we work" layout="split">
        <ul className="divide-y divide-line border-y border-line">
          {PRINCIPLES.map((p) => (
            <li
              key={p.title}
              className="grid gap-2 py-7 md:grid-cols-[15rem_1fr] md:gap-10"
            >
              <h3 className="font-display text-[1.3125rem] font-medium leading-snug">
                {p.title}
              </h3>
              <p className="text-muted">{p.text}</p>
            </li>
          ))}
        </ul>
      </Section>

      <Section id="who" title="Who we serve" tone="surface" layout="split">
        <div className="grid max-w-copy gap-5">
          <p>
            The people who own the documents: web and accessibility teams,
            records managers, clerks, and the counsel who has to answer for
            them. Read about{' '}
            <Link href="/solutions/higher-ed/" className="text-link">
              colleges and universities
            </Link>
            ,{' '}
            <Link href="/solutions/k12/" className="text-link">
              school districts
            </Link>{' '}
            and{' '}
            <Link href="/solutions/government/" className="text-link">
              state and local government
            </Link>
            .
          </p>
          <p>
            How we handle your documents, where they are stored and who
            processes them is in the{' '}
            <Link href="/trust/" className="text-link">
              trust center
            </Link>
            .
          </p>
        </div>
      </Section>

      <Section id="contact" title="Get in touch" layout="split">
        <div className="grid max-w-copy gap-5">
          <p>
            Write to{' '}
            <a href={`mailto:${SITE.contactEmail}`} className="text-link">
              {SITE.contactEmail}
            </a>{' '}
            and a person will answer. Security reports go to{' '}
            <a href={`mailto:${SITE.securityEmail}`} className="text-link">
              {SITE.securityEmail}
            </a>
            .
          </p>
          <div>
            <ButtonLink href="/contact/">Contact us</ButtonLink>
          </div>
        </div>
      </Section>
    </>
  );
}
