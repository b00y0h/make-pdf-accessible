import type { Metadata } from 'next';
import Link from 'next/link';
import { Container } from '@/components/Container';
import { LeadForm } from '@/components/LeadForm';
import { PageHeader } from '@/components/PageHeader';
import { SITE } from '@/content/site';

export const metadata: Metadata = {
  title: 'Contact us',
  description:
    'Ask about pricing, a pilot, procurement or how the platform handles your documents. Send a message or email us.',
};

export default function ContactPage() {
  return (
    <>
      <PageHeader
        title="Contact us"
        lede="Questions about pricing, procurement, a pilot or how we handle your documents. Send a message and a person on our team will answer it."
      />
      <Container className="grid gap-16 py-16 lg:grid-cols-12 lg:gap-12 lg:py-24">
        <section aria-labelledby="message-title" className="lg:col-span-7">
          <h2
            id="message-title"
            className="text-[1.875rem] leading-tight sm:text-title"
          >
            Send us a message
          </h2>
          <div className="mt-8 max-w-copy">
            <LeadForm source="contact" />
          </div>
        </section>
        <section
          aria-labelledby="email-title"
          className="self-start border-t-4 border-accent bg-tint p-6 sm:p-8 lg:col-span-5"
        >
          <h2 id="email-title" className="text-[1.75rem] leading-tight">
            Prefer email?
          </h2>
          <p className="mt-4">
            Write to{' '}
            <a
              href={`mailto:${SITE.contactEmail}`}
              className="text-link font-semibold wrap-anywhere"
            >
              {SITE.contactEmail}
            </a>
            .
          </p>
          <p className="mt-4">
            To report a security issue, email{' '}
            <a
              href={`mailto:${SITE.securityEmail}`}
              className="text-link font-semibold wrap-anywhere"
            >
              {SITE.securityEmail}
            </a>
            . Our{' '}
            <Link href="/security/" className="text-link">
              security page
            </Link>{' '}
            describes how we protect documents.
          </p>
        </section>
      </Container>
    </>
  );
}
