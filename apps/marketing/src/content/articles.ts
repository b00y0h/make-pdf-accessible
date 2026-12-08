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
    slug: 'title-ii-pdf-requirements',
    title: 'ADA Title II and PDFs: what the rule requires',
    description:
      'Which PDFs a public entity must make meet WCAG 2.1 AA under the DOJ Title II rule: the 2027 and 2028 deadlines, the five exceptions, and where to start.',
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
] as const;

export const articleHref = (slug: string) => `/resources/${slug}/`;

export function getArticle(slug: string): Article {
  const article = ARTICLES.find((a) => a.slug === slug);
  if (!article) throw new Error(`Unknown article: ${slug}`);
  return article;
}
