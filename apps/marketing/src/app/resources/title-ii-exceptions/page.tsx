import type { Metadata } from 'next';
import Link from 'next/link';
import { ArticleLayout, type Source } from '@/components/ArticleLayout';
import { ExceptionsDiagram } from '@/components/ExceptionsDiagram';
import { articleHref, getArticle } from '@/content/articles';
import { SHARE_IMAGE } from '@/content/site';

const article = getArticle('title-ii-exceptions');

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
    label: '28 CFR 35.201: exceptions (eCFR)',
    href: 'https://www.ecfr.gov/current/title-28/chapter-I/part-35/subpart-H/section-35.201',
  },
  {
    label: '28 CFR 35.104: definitions, including archived web content (eCFR)',
    href: 'https://www.ecfr.gov/current/title-28/chapter-I/part-35/subpart-A/section-35.104',
  },
  {
    label: 'ADA.gov: Small entity compliance guide',
    href: 'https://www.ada.gov/resources/small-entity-compliance-guide',
  },
  {
    label: 'Final rule, 89 FR 31320 (April 24, 2024)',
    href: 'https://www.federalregister.gov/documents/2024/04/24/2024-07758/nondiscrimination-on-the-basis-of-disability-accessibility-of-web-information-and-services-of-state',
  },
  {
    label:
      'Extension of compliance dates, interim final rule, 91 FR 20902 (April 20, 2026)',
    href: 'https://www.federalregister.gov/documents/2026/04/20/2026-07663/extension-of-compliance-dates-for-nondiscrimination-on-the-basis-of-disability-accessibility-of-web',
  },
];

export default function TitleIIExceptionsPage() {
  return (
    <ArticleLayout
      article={article}
      sources={SOURCES}
      lede="An old PDF is exempt from WCAG 2.1 AA under Title II if you posted it before your compliance date and nobody uses it now to apply for or use a service, or if it sits unchanged in a labeled archive kept only for reference. Forms, fee schedules and policies still in use must conform, however old they are."
    >
      <p>
        The ADA Title II web rule requires state and local governments, public
        schools and public colleges to meet WCAG 2.1 AA by April 26, 2027 or
        April 26, 2028 (2027 for populations of 50,000 or more, 2028 for smaller
        entities and special districts). Section 35.201 lists five kinds of
        content that do not have to. If you need the basics first, start with{' '}
        <Link href={articleHref('title-ii-pdf-requirements')}>
          what the rule requires for PDFs
        </Link>
        .
      </p>

      <h2>Is this PDF exempt? A six-question check</h2>
      <ExceptionsDiagram />
      <p>The same questions, in order:</p>
      <ol className="list-decimal pl-5">
        <li>
          Is it a PDF, word processing, presentation or spreadsheet file about
          one person, their property or their account, and password-protected or
          otherwise secured? If yes, it is exempt as an individualized document.
          An HTML account page does not qualify.
        </li>
        <li>
          Was it posted by a member of the public, not by you or anyone working
          for you under a contract, license or other arrangement? If yes, it is
          exempt as third-party content.
        </li>
        <li>
          Was it created before your compliance date, or is it a copy of paper
          or other media created before then? If no, it must conform.
        </li>
        <li>
          Do people currently use it to apply for, access or take part in your
          services, programs or activities? If yes, it must conform.
        </li>
        <li>
          Is it a PDF, word processing, presentation or spreadsheet file that
          was posted before your compliance date? If yes, it is exempt as a
          preexisting document.
        </li>
        <li>
          Is it in a clearly labeled archive area, kept only for reference,
          research or recordkeeping, and unchanged since it was archived? If
          yes, it is exempt as archived content. If no, it must conform.
        </li>
      </ol>
      <p>
        The chart covers documents and web pages. The fifth exception, for
        social media posts made before your compliance date, is simpler and is
        covered below.
      </p>

      <h2>Archived content exception</h2>
      <p>
        Archived content is exempt only when all four conditions in the
        definition hold:
      </p>
      <ul>
        <li>
          It was created before your compliance date, or it reproduces paper or
          other media created before then.
        </li>
        <li>It is kept only for reference, research or recordkeeping.</li>
        <li>It is kept in a special area for archived content.</li>
        <li>It has not been changed since it was archived.</li>
      </ul>
      <p>
        ADA.gov gives three examples. A 1998 water quality report kept in an
        archive section for research qualifies. A 2021 COVID-19 spreadsheet that
        was edited and then reposted to the archive does not, because it changed
        after archiving. City council minutes created after the compliance date
        never qualify, even if they are filed in the archive section.
      </p>
      <p>
        In practice, a labeled archive is a distinct section of the site with a
        short note saying the material is kept for reference, may not be fully
        accessible, and can be requested in another format, with a contact.
        Moving a file into that section does not help if a current page still
        sends people to it for a service.
      </p>

      <h2>
        Preexisting documents exception (PDFs posted before the compliance date)
      </h2>
      <p>
        The preexisting document exception covers word processing, presentation,
        PDF and spreadsheet files that were available on your site before your
        compliance date, unless they are <em>currently used</em> to apply for,
        gain access to or participate in your services, programs or activities.
      </p>
      <p>
        ADA.gov&apos;s examples: a PDF flyer for a 2018 Thanksgiving parade is
        exempt. A PDF business license application posted in 2020 that people
        still use to apply after the compliance date is not.
      </p>
      <p>Files that usually fail the &ldquo;currently used&rdquo; test:</p>
      <ul>
        <li>Permit and license applications</li>
        <li>Fee schedules</li>
        <li>Handbooks and policies still in force</li>
        <li>Maps and plans people need in order to use a service</li>
        <li>Syllabi and course materials for current terms</li>
      </ul>
      <p>
        If you update an old file after your compliance date, it no longer
        qualifies for the exception and has to conform.
      </p>

      <h2>Third-party, individualized and social media exceptions</h2>
      <ul>
        <li>
          <strong>Third-party content.</strong> A comment a resident posts on a
          town&apos;s message board is exempt. Anything posted by a contractor,
          vendor or anyone else acting for you is not, and the platform you
          provide for public posts still has to be accessible.
        </li>
        <li>
          <strong>Individualized, secured documents.</strong> A water bill PDF
          in a resident&apos;s secure account is exempt. The same bill shown as
          an HTML page is not, because the exception covers only document files,
          and neither is the portal itself.
        </li>
        <li>
          <strong>Social media posts</strong> made before your compliance date
          are exempt. Posts after it are not.
        </li>
      </ul>

      <h2>What an exception does not change</h2>
      <p>
        ADA.gov says you would likely still need to provide exempt content to a
        person with a disability who needs it, such as captioning an archived
        video for a deaf resident who asks. Name a contact on the archive page
        and set a turnaround target, such as five business days. Removing a file
        is also a legitimate choice. For cost-based limits, see{' '}
        <Link href={`${articleHref('title-ii-pdf-requirements')}#undue-burden`}>
          undue burden and alternate versions
        </Link>
        .
      </p>

      <h2>Keeping a record of each decision</h2>
      <p>
        The rule does not require a log of exception decisions. Keep one anyway:
        when a complaint arrives, a record made at the time is far easier to
        defend than a reconstruction. For each document, note:
      </p>
      <ul>
        <li>Its URL and the pages that link to it</li>
        <li>When it was posted and last changed</li>
        <li>
          The decision (remove, archive, exempt as preexisting, convert to a web
          page, or fix) and the exception relied on
        </li>
        <li>Why it is not currently used, in one sentence</li>
        <li>Who decided, and when</li>
      </ul>
      <p>
        Our <Link href="/free-report/">free website report</Link> lists every
        PDF linked from your public site, with page counts, which gives you the
        starting list.
      </p>
    </ArticleLayout>
  );
}
