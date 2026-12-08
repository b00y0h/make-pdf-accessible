import { ArticleLayout } from 'mpa-marketing';

const article = {
  slug: 'title-ii-pdf-requirements',
  title: 'ADA Title II accessibility requirements for PDFs',
  description:
    'The ADA Title II accessibility requirements for PDFs: WCAG 2.1 AA, the 2027 and 2028 deadlines, the five exceptions, and where to start.',
  published: '2026-12-08',
  updated: '2026-12-08',
};

const sources = [
  {
    label: '28 CFR part 35, subpart H: web and mobile accessibility (eCFR)',
    href: 'https://www.ecfr.gov/current/title-28/chapter-I/part-35/subpart-H',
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

export const TitleIIGuide = () => (
  <ArticleLayout
    article={article}
    sources={sources}
    lede="If you are a state or local government, a public school district or a public college, the PDFs on your website must meet WCAG 2.1 AA by April 26, 2027 or April 26, 2028, depending on your size. Some older documents are exempt. Most documents people still use are not."
  >
    <h2>Who the rule covers</h2>
    <p>
      The rule is part of the Department of Justice&apos;s regulations under
      Title II of the Americans with Disabilities Act. It applies to public
      entities: states, cities, counties, towns, special districts, public
      school districts, and public colleges and universities.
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
            Total population under 50,000, and all special district governments
          </td>
          <td className="whitespace-nowrap py-2">April 26, 2028</td>
        </tr>
      </tbody>
    </table>

    <h2>Title II accessibility requirements for a PDF</h2>
    <p>
      The rule adopts the Web Content Accessibility Guidelines (WCAG) 2.1,
      Levels A and AA. For a typical PDF, that means:
    </p>
    <ul>
      <li>
        The text is real text, not a scanned picture of a page. Scans need
        optical character recognition and then the rest of this list.
      </li>
      <li>
        The file is tagged, so a screen reader knows what is a heading, a list,
        a table or a footnote, and reads it in the right order.
      </li>
      <li>
        Tables have header cells marked, so each value can be read with its row
        and column.
      </li>
    </ul>
  </ArticleLayout>
);
