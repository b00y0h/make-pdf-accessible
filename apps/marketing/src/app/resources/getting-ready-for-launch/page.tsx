import type { Metadata } from 'next';
import Link from 'next/link';
import { ArticleLayout } from '@/components/ArticleLayout';
import { articleHref, getArticle } from '@/content/articles';
import { SHARE_IMAGE } from '@/content/site';

const article = getArticle('getting-ready-for-launch');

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

export default function GettingReadyForLaunchPage() {
  return (
    <ArticleLayout
      article={article}
      sources={[]}
      lede="If your city, county or district posts PDFs, the ADA Title II rule asks that they meet WCAG 2.1 AA. The deadline is 26 April 2027 for governments serving 50,000 people or more, and 26 April 2028 for smaller ones and special districts. Most offices start with the same question: how many PDFs do we actually have, and which ones matter? Here is what changed this week, and what we are getting ready for launch."
    >
      <h2>Available now: better results on hard files</h2>
      <p>
        Some PDFs, including many printed from a web browser, hide their text
        inside the page in a way screen readers could not reach. We now tag that
        text, so it is read aloud. Files that use fonts that aren&apos;t
        embedded, such as Tahoma or Calibri, now get a matching stand-in, so the
        layout stays where it was and the font no longer fails the PDF/UA check.
        Every font we substitute is listed for review.
      </p>

      <h2>Coming at launch: a faster free PDF inventory</h2>
      <p>
        Our crawler will fetch several pages at once, while keeping the limits
        it has always had: it identifies itself, follows your robots.txt and
        never fetches more than four pages a second from your site. Large sites
        will finish sooner. While a crawl runs, you will see how many addresses
        are left and a rough time to finish. If a crawl stops partway, it will
        pick up where it left off instead of starting over, one broken link will
        no longer stall the whole crawl, and PDFs that sit behind redirect links
        will be found too.
      </p>

      <h2>
        Coming at launch: Make accessible, from the WordPress Media Library
      </h2>
      <p>
        If your site runs on WordPress, our plugin already lists every PDF in
        your media library and every PDF your pages link to, checked on your own
        server, at no cost and with no account. At launch, account holders will
        be able to select Make accessible on any PDF, one at a time or in bulk.
        An Accessibility column will show where each file stands, and a PDFs
        filter will keep the list short. When the accessible version is ready,
        you choose what happens: replace the PDF at the same address and keep
        the original beside it, or turn it into a web page that links the
        original as a download, with the old address sending visitors to the new
        page.
      </p>

      <h2>Three new Title II guides</h2>
      <ul>
        <li>
          <Link href={articleHref('title-ii-pdf-requirements')}>
            What the Title II rule requires for PDFs
          </Link>
          : the deadlines, what WCAG 2.1 AA means for a PDF, and where to start.
        </li>
        <li>
          <Link href={articleHref('title-ii-exceptions')}>
            The five Title II exceptions, with a decision chart
          </Link>
          , so you can tell which documents may not need fixing at all.
        </li>
        <li>
          <Link href={articleHref('how-to-test-pdf-accessibility')}>
            How to test a PDF for accessibility
          </Link>
          .
        </li>
      </ul>

      <h2>Where to start</h2>
      <p>
        Not every PDF needs to be fixed. Some can be deleted, some archived,
        some turned into a web page, and the rest fixed, with a record for every
        document of what was decided and why: its evidence pack. To see where
        you stand, request a{' '}
        <Link href="/free-report/">free website inventory report</Link>.
      </p>
      <p>
        Or try the whole process on your own documents with a{' '}
        <Link href="/pilot/">30-day pilot on 2,000 pages</Link>, with the fee
        credited toward a plan. It starts with a free PDF inventory of your
        site.
      </p>
      <p>
        Bob
        <br />
        Make PDF Accessible
      </p>
    </ArticleLayout>
  );
}
