import type { Metadata } from 'next';
import Link from 'next/link';
import { Container } from '@/components/Container';
import { PageHeader } from '@/components/PageHeader';
import { ARTICLES, articleHref } from '@/content/articles';
import { formatLongDate } from '@/lib/dates';

export const metadata: Metadata = {
  title: 'Title II document accessibility resources',
  description:
    'Plain guides for public entities on the ADA Title II rule and PDFs: what the rule requires, exceptions, costs, and how to work through a document backlog.',
  alternates: { canonical: '/resources/' },
};

export default function ResourcesPage() {
  const articles = [...ARTICLES].sort((a, b) =>
    b.published.localeCompare(a.published)
  );
  return (
    <>
      <PageHeader
        title="Title II document accessibility resources"
        lede="Guides for the people who own the PDFs at cities, counties, school districts and public colleges. Each one cites the rule text and says what it does not settle."
      />
      <Container className="py-16 lg:py-24">
        <ul className="grid max-w-copy gap-10">
          {articles.map((article) => (
            <li key={article.slug}>
              <h2 className="text-[1.5rem] leading-tight">
                <Link href={articleHref(article.slug)}>{article.title}</Link>
              </h2>
              <p className="mt-3 text-lg text-muted">{article.description}</p>
              <p className="mt-2 text-sm text-muted">
                <time dateTime={article.updated}>
                  {formatLongDate(article.updated)}
                </time>
              </p>
            </li>
          ))}
        </ul>
      </Container>
    </>
  );
}
