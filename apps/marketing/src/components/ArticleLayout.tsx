import Link from 'next/link';
import type { ReactNode } from 'react';
import { ButtonLink } from '@/components/Button';
import { PilotSignupForm } from '@/components/PilotSignupForm';
import { Container } from '@/components/Container';
import { type Article, articleHref } from '@/content/articles';
import { SITE } from '@/content/site';
import { formatLongDate } from '@/lib/dates';

export type Source = { label: string; href: string };

// Shared frame for every guide under /resources/: breadcrumbs, one h1, the dates a reader
// needs to judge freshness, the body, the primary sources it relies on, a next step, and
// Article + BreadcrumbList structured data.
export function ArticleLayout({
  article,
  lede,
  sources,
  children,
}: {
  article: Article;
  lede: ReactNode;
  sources: readonly Source[];
  children: ReactNode;
}) {
  const url = `${SITE.url}${articleHref(article.slug)}`;
  const jsonLd = [
    {
      '@context': 'https://schema.org',
      '@type': 'Article',
      headline: article.title,
      description: article.description,
      datePublished: article.published,
      dateModified: article.updated,
      mainEntityOfPage: url,
      author: { '@type': 'Organization', name: SITE.name, url: SITE.url },
      publisher: { '@type': 'Organization', name: SITE.name, url: SITE.url },
    },
    {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        {
          '@type': 'ListItem',
          position: 1,
          name: 'Home',
          item: `${SITE.url}/`,
        },
        {
          '@type': 'ListItem',
          position: 2,
          name: 'Resources',
          item: `${SITE.url}/resources/`,
        },
        { '@type': 'ListItem', position: 3, name: article.title, item: url },
      ],
    },
  ];

  return (
    <>
      <script
        type="application/ld+json"
        // Static, build-time JSON from our own content: no user input reaches it.
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      <div className="border-b border-line">
        <Container className="pb-12 pt-10 lg:pb-16 lg:pt-14">
          <nav aria-label="Breadcrumb">
            <ol className="flex flex-wrap gap-2 text-sm text-muted">
              <li>
                <Link href="/" className="text-muted">
                  Home
                </Link>
                <span aria-hidden="true"> /</span>
              </li>
              <li>
                <Link href="/resources/" className="text-muted">
                  Resources
                </Link>
                <span aria-hidden="true"> /</span>
              </li>
              <li>
                <span aria-current="page">{article.title}</span>
              </li>
            </ol>
          </nav>
          <h1 className="mt-6 max-w-4xl text-[2.25rem] leading-[1.1] sm:text-[2.75rem] lg:text-[3.25rem]">
            {article.title}
          </h1>
          <p className="mt-6 max-w-copy text-lede text-muted">{lede}</p>
          <p className="mt-6 text-sm text-muted">
            Published{' '}
            <time dateTime={article.published}>
              {formatLongDate(article.published)}
            </time>
            {article.updated !== article.published ? (
              <>
                {' '}
                · Facts last checked{' '}
                <time dateTime={article.updated}>
                  {formatLongDate(article.updated)}
                </time>
              </>
            ) : null}
          </p>
        </Container>
      </div>
      <Container className="py-14 lg:py-20">
        <article className="record-copy max-w-copy">
          {children}
          {sources.length > 0 ? (
            <>
              <h2>Sources</h2>
              <ul>
                {sources.map((source) => (
                  <li key={source.href}>
                    <a href={source.href}>{source.label}</a>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
          <p className="text-sm text-muted">
            This guide explains the rule; it is not legal advice. Confirm how it
            applies to your organization with your counsel.
          </p>
        </article>
        <aside
          aria-labelledby="next-step-title"
          className="mt-16 max-w-copy border-t border-line pt-10"
        >
          <h2 id="next-step-title" className="text-title">
            See how many PDFs you have
          </h2>
          <p className="mt-4 text-lg text-muted">
            The free website report lists every PDF linked from your public
            site, with page counts.
          </p>
          <div className="mt-6 flex flex-wrap gap-4">
            <ButtonLink href="/free-report/">Get the free report</ButtonLink>
            <ButtonLink href="/check/" variant="secondary">
              Check one PDF
            </ButtonLink>
          </div>
        </aside>
        <aside
          id="pilot"
          aria-labelledby="pilot-signup-title"
          className="mt-16 max-w-copy border-t-4 border-accent bg-tint p-6 sm:p-8"
        >
          <h2 id="pilot-signup-title" className="text-title">
            Join the pilot
          </h2>
          <p className="mt-4 text-lg text-muted">
            We are taking pilot sign-ups before launch: thirty days on one
            domain, with your PDFs inventoried, triaged and fixed or converted.
            Signing up commits you to nothing.{' '}
            <Link href="/pilot/" className="text-link font-semibold">
              How the pilot works
            </Link>
          </p>
          <div className="mt-6">
            <PilotSignupForm />
          </div>
        </aside>
      </Container>
    </>
  );
}
