import type { Metadata } from 'next';
import Link from 'next/link';
import { ArticleLayout, type Source } from '@/components/ArticleLayout';
import { BacklogPace } from '@/components/BacklogPace';
import { DeadlineTimeline } from '@/components/DeadlineTimeline';
import { articleHref, getArticle } from '@/content/articles';
import { SHARE_IMAGE } from '@/content/site';

const article = getArticle('title-ii-countdown');

export const metadata: Metadata = {
  title: article.title,
  description: article.description,
  alternates: { canonical: articleHref(article.slug) },
  openGraph: {
    type: 'article',
    title: article.title,
    description: article.description,
    url: articleHref(article.slug),
    publishedTime: article.published,
    modifiedTime: article.updated,
    images: [SHARE_IMAGE],
  },
};

const SOURCES: readonly Source[] = [
  {
    label: '28 CFR part 35, subpart H: web and mobile accessibility (eCFR)',
    href: 'https://www.ecfr.gov/current/title-28/chapter-I/part-35/subpart-H',
  },
  {
    label:
      'Extension of compliance dates, interim final rule, 91 FR 20902 (April 20, 2026)',
    href: 'https://www.federalregister.gov/documents/2026/04/20/2026-07663/extension-of-compliance-dates-for-nondiscrimination-on-the-basis-of-disability-accessibility-of-web',
  },
  {
    label: 'ADA.gov: Title II web rule overview',
    href: 'https://www.ada.gov/title-ii-web-rule/',
  },
];

export default function TitleIICountdownPage() {
  return (
    <ArticleLayout
      article={article}
      sources={SOURCES}
      lede="How many days are left before the ADA Title II web rule applies to you, and how many documents a week it takes to get your PDFs ready in time."
    >
      <h2>The dates</h2>
      <p>
        State and local governments, public school districts and public colleges
        serving 50,000 people or more must meet WCAG 2.1 AA by April 26, 2027.
        Smaller ones and special districts have until April 26, 2028. Size is
        the population of the government you belong to, not the number of people
        who visit your site.
      </p>
      <DeadlineTimeline />

      <h2>Your weekly pace</h2>
      <p>
        Divide the documents that need work by the weeks you have left. If you
        don&apos;t know the number yet, a{' '}
        <Link href="/free-report/">free website report</Link> counts the PDFs on
        your site.
      </p>
      <BacklogPace />
      <p>
        The pace falls once you take out what the rule does not cover. Archived
        documents and some older ones can be exempt:{' '}
        <Link href={articleHref('title-ii-exceptions')}>
          which PDFs are exempt
        </Link>{' '}
        explains the five exceptions and how to record each decision.
      </p>

      <h2>A plan that fits the time left</h2>
      <ol>
        <li>
          <strong>Count.</strong> List every PDF on your sites and where it is
          linked from.
        </li>
        <li>
          <strong>Decide.</strong> Mark each one to fix, convert to a web page,
          archive or remove, and write down why.
        </li>
        <li>
          <strong>Start with what people use.</strong> Forms, applications,
          agendas and anything linked from your home page go first.
        </li>
        <li>
          <strong>Fix and check.</strong> Fix the documents, validate them, and
          have a person check what software is unsure about.
        </li>
        <li>
          <strong>Publish and keep the record.</strong> Replace the old files
          where people find them, and keep the evidence of what was done.
        </li>
      </ol>
      <p>
        <Link href={articleHref('how-to-test-pdf-accessibility')}>
          How to test a PDF for accessibility
        </Link>{' '}
        covers step four in detail.
      </p>
    </ArticleLayout>
  );
}
