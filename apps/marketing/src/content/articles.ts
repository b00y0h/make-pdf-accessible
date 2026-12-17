// Every published guide under /resources/. The hub, the sitemap (through ROUTES) and each
// article's structured data read from here, so a guide is listed in one place.

export type Article = {
  slug: string;
  title: string;
  description: string;
  // ISO dates. `updated` changes whenever a fact, date or figure in the guide is rechecked.
  published: string;
  updated: string;
};

export const ARTICLES: readonly Article[] = [
  {
    slug: 'title-ii-countdown',
    title: 'Title II countdown: days left and your weekly pace',
    description:
      'Days left until the ADA Title II web rule applies in 2027 and 2028, and how many PDFs a week it takes to get your backlog ready in time.',
    published: '2026-12-17',
    updated: '2026-12-17',
  },
  {
    slug: 'title-ii-pdf-requirements',
    title: 'ADA Title II accessibility requirements for PDFs',
    description:
      'The ADA Title II accessibility requirements for PDFs: WCAG 2.1 AA, the 2027 and 2028 deadlines, the five exceptions, and where to start.',
    published: '2026-12-08',
    updated: '2026-12-08',
  },
  {
    slug: 'title-ii-exceptions',
    title: 'Title II exceptions: which PDFs are exempt',
    description:
      'How the five ADA Title II exceptions apply to PDFs, with a decision chart, ADA.gov’s examples, and how to record each decision for your backlog.',
    published: '2026-12-08',
    updated: '2026-12-08',
  },
  {
    slug: 'how-to-test-pdf-accessibility',
    title: 'How to test a PDF for accessibility',
    description:
      'Test a PDF for accessibility in four steps: quick triage, a checker such as PAC or Acrobat, manual checks, and a screen reader pass.',
    published: '2026-12-08',
    updated: '2026-12-08',
  },
  {
    slug: 'getting-ready-for-launch',
    title:
      'Getting ready for launch: better results on hard PDFs today, and what’s coming next',
    description:
      'Better results on hard PDFs are available now. A faster free PDF inventory and Make accessible in WordPress are coming at launch, with three new Title II guides.',
    published: '2026-12-08',
    updated: '2026-12-08',
  },
] as const;

export const articleHref = (slug: string) => `/resources/${slug}/`;

export function getArticle(slug: string): Article {
  const article = ARTICLES.find((a) => a.slug === slug);
  if (!article) throw new Error(`Unknown article: ${slug}`);
  return article;
}
