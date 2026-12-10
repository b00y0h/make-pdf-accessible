import type { Metadata } from 'next';
import Link from 'next/link';
import { ArticleLayout, type Source } from '@/components/ArticleLayout';
import { articleHref, getArticle } from '@/content/articles';
import { SHARE_IMAGE } from '@/content/site';

const article = getArticle('how-to-test-pdf-accessibility');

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
    label: 'W3C: Web Content Accessibility Guidelines (WCAG) 2.1',
    href: 'https://www.w3.org/TR/WCAG21/',
  },
  {
    label: 'PDF Association: PAC (PDF Accessibility Checker)',
    href: 'https://pdfa.org/product/pac/',
  },
  {
    label: 'PAC: What’s new in PAC 2024',
    href: 'https://pac.pdf-accessibility.org/en/resources/quickstart-guide/whats-new-in-pac-2024',
  },
  {
    label: 'Adobe: Using the Acrobat Pro accessibility checker',
    href: 'https://www.adobe.com/accessibility/products/acrobat/using-acrobat-pro-accessibility-checker.html',
  },
  {
    label: 'Clemson University: Manual checks for PDF accessibility',
    href: 'https://www.clemson.edu/accessibility/digital/guides/pdf/check-accessibility/manual-checks.html',
  },
  {
    label: 'veraPDF: open-source PDF/A and PDF/UA validator',
    href: 'https://verapdf.org/',
  },
  {
    label: 'NV Access: NVDA screen reader',
    href: 'https://www.nvaccess.org/',
  },
  {
    label: 'Vispero (formerly TPGi): Colour Contrast Analyser',
    href: 'https://vispero.com/colour-contrast-analyser/',
  },
];

export default function TestPdfAccessibilityPage() {
  return (
    <ArticleLayout
      article={article}
      sources={SOURCES}
      lede="Run an automated checker first, then check by hand what no tool can judge: reading order, whether alt text describes the image, whether tables read correctly, and whether someone using a screen reader can get through the document. A clean checker report on its own does not mean a PDF is accessible."
    >
      <h2>What you are testing against</h2>
      <p>
        For public entities under the ADA Title II rule, the standard is WCAG
        2.1 Level AA (see{' '}
        <Link href={articleHref('title-ii-pdf-requirements')}>
          Title II accessibility requirements for PDFs
        </Link>
        ). PDF/UA (ISO 14289) is a separate standard for how an accessible PDF
        is built: which parts must be tagged and how. Most checkers test against
        both. A PDF that meets PDF/UA is usually well on its way to WCAG, but
        the two are not the same test.
      </p>

      <h2>Step 1: a two-minute triage</h2>
      <p>Before running any tool, answer two questions.</p>
      <ul>
        <li>
          <strong>Is the text real text?</strong> Try to select a sentence or
          search for a word. If you can&apos;t, the page is a scanned image. It
          needs optical character recognition before anything else, and every
          check below will fail until then.
        </li>
        <li>
          <strong>Is it tagged?</strong> In Acrobat or Acrobat Reader, open
          File, then Document Properties. The Description tab shows
          &ldquo;Tagged PDF: Yes&rdquo; or &ldquo;No&rdquo;. An untagged PDF has
          no structure a screen reader can use.
        </li>
      </ul>
      <p>
        Our <Link href="/check/">free PDF check</Link> answers both for one
        file, and also reports whether the document has a title and a language
        set.
      </p>

      <h2>Step 2: run a PDF accessibility checker (PAC, Acrobat or veraPDF)</h2>
      <p>
        Automated checkers find the problems a machine can see: missing tags,
        images with no alternative text, a missing title or language, table
        cells with no headers, form fields with no labels. Three are widely
        used:
      </p>
      <ul>
        <li>
          <strong>PAC (PDF Accessibility Checker).</strong> Free, Windows only,
          made by axes4. PAC 2024 checks a file against PDF/UA and WCAG rule
          sets and adds plausibility checks, such as flagging a long document
          with no headings. Its screen reader preview and structure preview are
          useful for the manual steps below.
        </li>
        <li>
          <strong>Acrobat Pro&apos;s accessibility checker.</strong> Built in
          and convenient if you already fix files in Acrobat. Its report lists
          each item as passed, failed or needing a manual check. It always asks
          you to check reading order and color contrast yourself.
        </li>
        <li>
          <strong>veraPDF.</strong> An open-source validator for PDF/UA (and
          PDF/A). It has no screen reader preview, but its command line can
          validate a whole folder at once.
        </li>
      </ul>
      <p>
        PAC runs only on Windows. On a Mac, use Acrobat Pro or veraPDF, or run
        PAC in a Windows virtual machine.
      </p>

      <h2>How to read the checker&apos;s results</h2>
      <p>
        PAC reports PDF/UA and WCAG results separately and counts failures for
        each checkpoint. A WCAG pass in PAC, or in any checker, covers only the
        criteria a machine can test. In Acrobat, &ldquo;Needs manual
        check&rdquo; is not a failure; it is a list of things you still have to
        look at. Fix every failure, rerun the checker, and then do the manual
        checks below.
      </p>

      <h2>Step 3: the manual checks</h2>
      <p>
        These need a person: a tool can see that tags exist but not whether they
        are correct.
      </p>
      <ul>
        <li>
          <strong>Reading order.</strong> Step through the tags (Acrobat&apos;s
          Tags panel, or PAC&apos;s screen reader preview) and confirm the
          content comes out in the order a sighted reader would follow,
          including columns, sidebars and footnotes.
        </li>
        <li>
          <strong>Headings.</strong> The heading tags should match the
          document&apos;s visible outline, without skipped levels, and every
          visual heading should be tagged as one.
        </li>
        <li>
          <strong>Alternative text.</strong> Read each one: does it give the
          information the image gives? Charts need the finding, not &ldquo;bar
          chart&rdquo;. Decorative images, running headers and footers, and page
          numbers should be marked as artifacts so they are skipped.
        </li>
        <li>
          <strong>Tables.</strong> Header cells are marked as headers, tables
          used only for layout are not tagged as data tables, and complex tables
          say which headers apply to which cells.
        </li>
        <li>
          <strong>Lists and links.</strong> Lists are tagged as lists, and each
          link&apos;s purpose is clear from its text or the sentence around it.
        </li>
        <li>
          <strong>Forms.</strong> Every field has a label a screen reader
          announces, the tab order follows the visual order, and the form can be
          filled in and submitted with a keyboard.
        </li>
        <li>
          <strong>Title, language and bookmarks.</strong> Under File, Document
          Properties, Initial View, set Show to &ldquo;Document Title&rdquo; so
          the title appears instead of the file name. Passages in another
          language need their own language setting. Long documents should have
          bookmarks that match the headings.
        </li>
        <li>
          <strong>Color and contrast.</strong> Body text needs a contrast ratio
          of at least 4.5:1 (3:1 for large text), and meaning is never carried
          by color alone. The free Colour Contrast Analyser from Vispero
          (formerly TPGi) measures any two colors on screen.
        </li>
      </ul>

      <h2>Step 4: listen to it with a screen reader</h2>
      <p>
        Last, open the PDF in Acrobat Reader with a screen reader and try to use
        it. NVDA is free on Windows. Jump between headings, move through a table
        cell by cell, and fill in a form field. If you get lost, a screen reader
        user will too.
      </p>

      <h2>Testing more than a few files</h2>
      <p>
        Full manual testing takes real time per document, so few teams can do it
        for every file. Run an automated checker across everything, then do the
        manual checks on the forms and documents people use now. Before testing,
        remove or archive what nobody needs; the{' '}
        <Link href={articleHref('title-ii-exceptions')}>
          Title II exceptions guide
        </Link>{' '}
        helps sort those. Keep the result of each test with the file, so you can
        show what was checked and when.
      </p>
    </ArticleLayout>
  );
}
