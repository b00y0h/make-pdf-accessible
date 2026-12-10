import type { Metadata } from 'next';
import Link from 'next/link';
import { ArticleLayout, type Source } from '@/components/ArticleLayout';
import { articleHref, getArticle } from '@/content/articles';
import { SHARE_IMAGE } from '@/content/site';

const article = getArticle('title-ii-pdf-requirements');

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
    label: 'Final rule, 89 FR 31320 (April 24, 2024)',
    href: 'https://www.federalregister.gov/documents/2024/04/24/2024-07758/nondiscrimination-on-the-basis-of-disability-accessibility-of-web-information-and-services-of-state',
  },
  {
    label: 'ADA.gov: Small entity compliance guide',
    href: 'https://www.ada.gov/resources/small-entity-compliance-guide',
  },
  {
    label: 'ADA.gov: Title II web rule overview',
    href: 'https://www.ada.gov/title-ii-web-rule/',
  },
];

export default function TitleIIPdfRequirementsPage() {
  return (
    <ArticleLayout
      article={article}
      sources={SOURCES}
      lede="If you are a state or local government, a public school district or a public college, the PDFs on your website must meet WCAG 2.1 AA by April 26, 2027 or April 26, 2028, depending on your size. Some older documents are exempt. Most documents people still use are not."
    >
      <h2>Who the rule covers</h2>
      <p>
        The rule is part of the Department of Justice&apos;s regulations under
        Title II of the Americans with Disabilities Act. It applies to public
        entities: states, cities, counties, towns, special districts, public
        school districts, and public colleges and universities. It covers web
        content and mobile apps they provide directly and those they provide
        through a contract, license or other arrangement, so a document hosted
        by a vendor on your behalf counts.
      </p>
      <p>
        Documents are web content. A PDF, Word file, slide deck or spreadsheet
        linked from your site is in scope the same way an HTML page is.
      </p>

      <h2>Title II compliance deadlines</h2>
      <table className="w-full border-collapse text-left">
        <caption className="sr-only">Title II compliance dates</caption>
        <thead>
          <tr className="border-b border-line">
            <th scope="col" className="py-2 pr-4">
              Public entity
            </th>
            <th scope="col" className="py-2">
              Compliance date
            </th>
          </tr>
        </thead>
        <tbody>
          <tr className="border-b border-line">
            <td className="py-2 pr-4">Total population of 50,000 or more</td>
            <td className="whitespace-nowrap py-2">April 26, 2027</td>
          </tr>
          <tr className="border-b border-line">
            <td className="py-2 pr-4">
              Total population under 50,000, and all special district
              governments
            </td>
            <td className="whitespace-nowrap py-2">April 26, 2028</td>
          </tr>
        </tbody>
      </table>
      <p>
        These dates come from an interim final rule published on April 20, 2026,
        which pushed both deadlines back about a year. The original dates were
        April 24, 2026 and April 26, 2027. The Department said the change does
        not alter any other part of the 2024 rule, so the standard and the
        exceptions below are unchanged. It also said it may propose changes to
        the rule&apos;s substance during the extension, so check back before
        relying on these dates.
      </p>
      <p>
        For most governments, population means the most recent decennial Census
        count, which is 2020. A department or agency uses the population of the
        government it belongs to, so a city police department follows the
        city&apos;s date. Independent school districts use the Census
        Bureau&apos;s Small Area Income and Poverty Estimates. ADA.gov&apos;s
        small entity guide walks through each case.
      </p>

      <h2>Title II accessibility requirements for a PDF</h2>
      <p>
        The rule adopts the Web Content Accessibility Guidelines (WCAG) 2.1,
        Levels A and AA. WCAG was written for web pages, but its success
        criteria apply to documents too. For a typical PDF, that means:
      </p>
      <ul>
        <li>
          The text is real text, not a scanned picture of a page. Scans need
          optical character recognition and then the rest of this list.
        </li>
        <li>
          The file is tagged, so a screen reader knows what is a heading, a
          list, a table or a footnote, and reads it in the right order.
        </li>
        <li>
          Charts, photos and diagrams that carry meaning have text alternatives.
          Decorative images are marked so they are skipped.
        </li>
        <li>
          Tables have header cells marked, so each value can be read with its
          row and column.
        </li>
        <li>
          The document has a title and a language set, and each link&apos;s
          purpose is clear from its text or the sentence around it.
        </li>
        <li>
          Form fields have labels and can be filled in and submitted with a
          keyboard.
        </li>
        <li>Text and important graphics have enough color contrast.</li>
      </ul>
      <p>
        You may see PDF/UA mentioned alongside WCAG. PDF/UA is an ISO standard
        for how accessible PDFs are built, and checkers that test against it are
        useful. The Title II rule itself names WCAG 2.1 AA.
      </p>
      <p>
        Automated checkers, including Acrobat&apos;s and the free PDF
        Accessibility Checker (PAC), catch missing tags, titles and alt text.
        They cannot tell whether the reading order is right or whether alt text
        describes the image well; a person has to review those. Our{' '}
        <Link href="/check/">free PDF check</Link> gives a quick first read on a
        single file.
      </p>

      <h2>Which PDFs are exempt: the five exceptions</h2>
      <p>
        Section 35.201 lists five kinds of content that do not have to meet WCAG
        2.1 AA. Each has conditions, and a document that fails any one of them
        is back in scope.
      </p>
      <ol className="list-decimal pl-5">
        <li>
          <strong>Archived web content.</strong> All four conditions must hold:
          it was created before your compliance date (or reproduces paper or
          other media from before then); it is kept only for reference, research
          or recordkeeping; it sits in an area clearly marked as an archive; and
          it has not been changed since it was archived.
        </li>
        <li>
          <strong>Preexisting conventional electronic documents.</strong> PDFs,
          word processing files, presentations and spreadsheets posted before
          your compliance date, unless they are currently used to apply for,
          access or take part in your services, programs or activities.
        </li>
        <li>
          <strong>Content posted by third parties</strong>, such as a member of
          the public commenting on your page. This does not cover anyone posting
          under a contract, license or other arrangement with you.
        </li>
        <li>
          <strong>Individualized, secured documents.</strong> Documents about a
          specific person, their property or their account that are password
          protected or otherwise secured, such as a utility bill in a resident
          portal.
        </li>
        <li>
          <strong>Preexisting social media posts</strong> made before your
          compliance date.
        </li>
      </ol>
      <p>
        The second exception is the one that decides most of a PDF backlog, and
        the word that matters is <em>currently</em>. ADA.gov&apos;s example is a
        business license application posted as a PDF in 2020 that people still
        use to apply after the compliance date. It is old, but it is not exempt.
        The same reasoning covers fee schedules, permit forms, program handbooks
        and anything else a resident or student needs today.
      </p>
      <p>
        An exception lifts the WCAG requirement only. If someone with a
        disability asks for an exempt document, you generally still have to
        provide the information in an accessible form under Title II&apos;s
        effective communication rules. Our guide to{' '}
        <Link href={articleHref('title-ii-exceptions')}>
          which PDFs are exempt
        </Link>{' '}
        walks through each exception with a decision chart.
      </p>

      <h2 id="undue-burden">
        Undue burden, alternate versions and other limits
      </h2>
      <ul>
        <li>
          <strong>Waiting until after the deadline.</strong> Content you post
          after your compliance date has to conform unless the third-party or
          individualized-document exception applies. That includes agenda
          packets, minutes and budgets published through an agenda-management
          vendor.
        </li>
        <li>
          <strong>An accessible version on request</strong> for documents that
          are in scope. The rule allows a conforming alternate version only
          where technical or legal limits make the original impossible to make
          accessible.
        </li>
        <li>
          <strong>Cost, without a documented decision.</strong> Section 35.204
          allows a fundamental alteration or undue burden defense, but the
          entity has to prove it. The head of the entity or a designee must
          decide after considering all available resources, put the reasons in
          writing, and still do whatever else it can to give people the same
          benefits.
        </li>
      </ul>
      <p>
        Section 35.205 does treat some noncompliance as compliant: when its
        impact is so small that people with disabilities can still get the same
        information and services with substantially equivalent timeliness,
        privacy, independence and ease of use. Don&apos;t build a plan around
        it: you would have to show the impact was minimal, one document at a
        time.
      </p>

      <h2>Where to start</h2>
      <ol className="list-decimal pl-5">
        <li>
          <strong>Count what you have.</strong> List every document linked from
          your sites, with its page count, where it is linked, and when it was
          posted. Count from the links on your pages, not only your CMS media
          library: old news posts, meeting pages and department sites link files
          the library doesn&apos;t show. Our{' '}
          <Link href="/free-report/">free website report</Link> does this crawl
          for you.
        </li>
        <li>
          <strong>Sort each one.</strong> Remove what is outdated, move true
          records into a labeled archive, turn text-heavy documents into web
          pages, and fix the rest, starting with the forms and documents people
          use most.
        </li>
        <li>
          <strong>Stop adding to the pile.</strong> Make new documents
          accessible when they are created: accessible templates, export
          settings that keep tags, and a check before anything is posted.
        </li>
        <li>
          <strong>Write down each decision.</strong> For every document you
          archive, remove or treat as exempt, record which exception applies and
          why. That record is what you will point to if a complaint arrives. The{' '}
          <Link href={articleHref('title-ii-exceptions')}>
            exceptions guide
          </Link>{' '}
          lists what to record.
        </li>
      </ol>
      <p>
        Our <Link href="/solutions/government/">government</Link> and{' '}
        <Link href="/solutions/higher-ed/">higher education</Link> pages
        describe how we work through a backlog like this, and what we check by
        hand.
      </p>
    </ArticleLayout>
  );
}
