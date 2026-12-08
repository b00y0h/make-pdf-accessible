import type { Metadata } from 'next';
import Link from 'next/link';
import { ButtonLink } from '@/components/Button';
import { Container } from '@/components/Container';
import { PageHeader } from '@/components/PageHeader';
import { Section } from '@/components/Section';
import { articleHref } from '@/content/articles';
import {
  INVENTORY_ENGAGEMENT,
  PAGE_PACKS,
  PLANS,
  VERIFIED_TIER,
} from '@/content/site';

export const metadata: Metadata = {
  title: 'PDF remediation and accessibility services',
  description:
    'PDF remediation for cities, counties, school districts and colleges: what it covers, how pilots work, and per-page prices published online.',
  alternates: { canonical: '/pdf-remediation-services/' },
};

const starter = PLANS.find((plan) => plan.id === 'starter');

const usd = (n: number) =>
  n.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: n % 1 === 0 ? 0 : 2,
  });

const INCLUDED = [
  {
    title: 'Real text',
    text: 'Scanned pages get optical character recognition, so the words can be read, searched and tagged.',
  },
  {
    title: 'Tags and reading order',
    text: 'Headings, lists, tables, figures and footnotes are tagged, in the order a reader follows, including columns and sidebars.',
  },
  {
    title: 'Alternative text',
    text: 'Images that carry meaning get a description of what they show; decorative ones are marked so screen readers skip them.',
  },
  {
    title: 'Tables and forms',
    text: 'Header cells are marked so each value reads with its row and column. Form fields get labels and a working tab order.',
  },
  {
    title: 'Title, language and bookmarks',
    text: 'The document title shows instead of the file name, the language is set, and long documents get bookmarks.',
  },
  {
    title: 'Checking the result',
    text: 'Each file is tested against PDF/UA and the WCAG 2.1 AA criteria a machine can test, and a person reviews what a machine cannot judge.',
  },
];

const QUESTIONS = [
  'Which standard do you remediate to, and what do you hand back to show it was met?',
  'Which parts are automated and which are reviewed by a person?',
  'What does a page cost, and is that price written down before we send files?',
  'Do you also tell us which files do not need fixing, or do you fix everything we send?',
  'How long does a batch take, and what happens to files people upload next month?',
  'Who handles our documents, where are they stored, and for how long?',
];

export default function PdfRemediationServicesPage() {
  return (
    <>
      <PageHeader
        title="PDF remediation services for cities, counties, schools and colleges"
        lede="We remediate existing PDFs to WCAG 2.1 AA and PDF/UA, so people using screen readers and other assistive technology can read them: tags, reading order, alt text, tables and forms. Prices are published per page."
      >
        <div className="flex flex-wrap gap-3">
          <ButtonLink href="/pilot/">Request a pilot</ButtonLink>
          <ButtonLink href="/check/" variant="secondary">
            Check one PDF free
          </ButtonLink>
        </div>
        <p className="mt-4 text-[0.9375rem] text-muted">
          We are taking new institutions through 30-day pilots on one domain.
          The automated service is not yet generally available;{' '}
          <a href="#availability" className="text-link">
            see what is available today
          </a>
          .
        </p>
      </PageHeader>

      <Section
        id="included"
        title="What our PDF remediation services include"
        lede="Remediation turns an existing PDF into one people can use with assistive technology. For each file, the work covers:"
        layout="split"
      >
        <dl className="divide-y divide-line border-y border-line">
          {INCLUDED.map((item) => (
            <div
              key={item.title}
              className="grid gap-2 py-6 md:grid-cols-[14rem_1fr] md:gap-10"
            >
              <dt className="font-semibold">{item.title}</dt>
              <dd className="text-muted">{item.text}</dd>
            </div>
          ))}
        </dl>
        <p className="mt-8 max-w-copy">
          Some documents are better as web pages. Text-heavy reports and notices
          can be converted to accessible HTML instead, at the same per-page
          price.
        </p>
      </Section>

      <Section
        id="before"
        title="Decide which PDFs need fixing"
        lede="Not every PDF on a public site has to be remediated. Under the ADA Title II rule, some archived content and some older documents that nobody uses to get services are exempt, and some files can simply be removed."
        tone="surface"
        layout="split"
      >
        <p className="max-w-copy">
          Before quoting, we list every PDF on your site and recommend, for each
          one, whether to remove, archive, convert or fix it, citing the rule.
          Your staff confirm each decision; the recommendations are not legal
          advice, and your counsel decides. The{' '}
          <Link href={articleHref('title-ii-exceptions')} className="text-link">
            Title II exceptions guide
          </Link>{' '}
          explains the tests.
        </p>
        <p className="mt-4 max-w-copy">
          The Inventory and Triage engagement costs{' '}
          {usd(INVENTORY_ENGAGEMENT.price)} {INVENTORY_ENGAGEMENT.unit} (
          {usd(INVENTORY_ENGAGEMENT.smallSitePrice)} for a site with fewer than
          1,000 PDFs) and is credited to a plan.
        </p>
      </Section>

      <Section
        id="prices"
        title="PDF remediation cost per page"
        lede="These are the prices that apply when the service is generally available. The same per-page price applies whether a document is fixed as a PDF or converted to HTML. Many remediation vendors quote only on request."
        layout="split"
      >
        <table className="w-full border-collapse text-left">
          <caption className="sr-only">PDF remediation prices</caption>
          <thead>
            <tr className="border-b border-ink text-[0.9375rem]">
              <th scope="col" className="py-3 pr-6 font-semibold">
                Option
              </th>
              <th scope="col" className="py-3 text-right font-semibold">
                Price
              </th>
            </tr>
          </thead>
          <tbody>
            <tr className="border-b border-line">
              <th scope="row" className="py-4 pr-6 font-normal">
                Starter plan, {starter?.pagesIncluded?.toLocaleString('en-US')}{' '}
                automated pages a year
              </th>
              <td className="py-4 text-right font-semibold">
                {starter?.price} a month
              </td>
            </tr>
            {PAGE_PACKS.map((pack) => (
              <tr key={pack.pages} className="border-b border-line">
                <th scope="row" className="py-4 pr-6 font-normal">
                  Page pack, {pack.pages.toLocaleString('en-US')} automated
                  pages, one time
                </th>
                <td className="py-4 text-right font-semibold tabular-nums">
                  {usd(pack.price)}
                </td>
              </tr>
            ))}
            {[
              VERIFIED_TIER.flagged,
              VERIFIED_TIER.full,
              VERIFIED_TIER.complex,
            ].map((tier) => (
              <tr key={tier.label} className="border-b border-line">
                <th scope="row" className="py-4 pr-6 font-normal">
                  {tier.label} (from launch)
                </th>
                <td className="py-4 text-right font-semibold tabular-nums">
                  {usd(tier.price)}/page
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-6">
          <Link href="/pricing/" className="text-link font-semibold">
            See every plan and the page calculator
          </Link>
        </p>
      </Section>

      <Section
        id="availability"
        title="What is available today"
        lede="Pilots are open now. The full service launches later."
        tone="surface"
        layout="split"
      >
        <ul className="grid max-w-copy gap-4">
          <li>
            <strong>Available now:</strong> the{' '}
            <Link href="/check/" className="text-link">
              free PDF check
            </Link>{' '}
            and 30-day{' '}
            <Link href="/pilot/" className="text-link">
              pilots
            </Link>{' '}
            on one domain, with success criteria agreed up front. The pilot fee
            is credited to the first year of a Campus or Enterprise plan signed
            within 90 days.
          </li>
          <li>
            <strong>Planned for launch:</strong> self-serve plans and page
            packs, the automated remediation pipeline with independent PDF/UA
            validation on every output, the Verified human-review tier (
            {VERIFIED_TIER.turnaround} turnaround), signed evidence packs, and
            publishing fixed files back to WordPress and Drupal with redirects.
          </li>
          <li>
            <strong>Security and procurement:</strong> see the{' '}
            <Link href="/security/" className="text-link">
              security overview
            </Link>{' '}
            and the{' '}
            <Link href="/trust/" className="text-link">
              trust center
            </Link>{' '}
            for how documents are handled and the status of our VPAT, HECVAT and
            SOC 2 reports.
          </li>
        </ul>
      </Section>

      <Container className="py-16 lg:py-24">
        <section aria-labelledby="questions-title" className="max-w-copy">
          <h2
            id="questions-title"
            className="text-[1.875rem] leading-tight sm:text-title"
          >
            Questions to ask any remediation vendor
          </h2>
          <p className="mt-4 text-lg text-muted">
            Whoever you hire, including us, get written answers to these.
          </p>
          <ol className="mt-8 list-decimal space-y-3 pl-5">
            {QUESTIONS.map((q) => (
              <li key={q}>{q}</li>
            ))}
          </ol>
          <p className="mt-8">
            To check a vendor&apos;s work yourself, see{' '}
            <Link
              href={articleHref('how-to-test-pdf-accessibility')}
              className="text-link"
            >
              how to test a PDF for accessibility
            </Link>
            .
          </p>
          <h2 className="mt-16 text-[1.875rem] leading-tight sm:text-title">
            PDF accessibility services by type of institution
          </h2>
          <ul className="mt-6 grid gap-3">
            <li>
              <Link href="/solutions/government/" className="text-link">
                Cities, counties and special districts
              </Link>
            </li>
            <li>
              <Link href="/solutions/k12/" className="text-link">
                School districts
              </Link>
            </li>
            <li>
              <Link href="/solutions/higher-ed/" className="text-link">
                Colleges and universities
              </Link>
            </li>
          </ul>
          <div className="mt-12 flex flex-wrap gap-3">
            <ButtonLink href="/pilot/">Request a pilot</ButtonLink>
            <ButtonLink href="/check/" variant="secondary">
              Check one PDF free
            </ButtonLink>
          </div>
        </section>
      </Container>
    </>
  );
}
