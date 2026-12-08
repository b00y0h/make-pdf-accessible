import type { Metadata } from 'next';
import { Container } from '@/components/Container';
import { DraftNotice, LegalTable } from '@/components/LegalTable';
import { PageHeader } from '@/components/PageHeader';
import { SITE } from '@/content/site';

export const metadata: Metadata = {
  title: 'Subprocessors',
  description:
    'The companies that process customer data for Make PDF Accessible, what each one does, what data it handles and where.',
};

const UPDATED = 'December 8, 2026';

// Keep in step with docs/LEGAL-REVIEW.md L2 and the code: a new vendor that touches customer
// data is added here, with notice to customers, before it is used.
export default function SubprocessorsPage() {
  return (
    <>
      <PageHeader
        title="Subprocessors"
        lede="The companies that process customer data for us, what each one does, and where."
      />
      <Container className="py-16 lg:py-24">
        <article className="record-copy max-w-copy">
          <DraftNotice updated={UPDATED} />
          <p>
            Each of these companies processes data only to help us provide the
            service, under written data protection terms at least as protective
            as our commitments to you. See our{' '}
            <a href="/privacy/">privacy policy</a> for how we handle data.
          </p>

          <h2 id="customer-content">Customer content</h2>
          <LegalTable
            caption="Subprocessors that handle customer documents and accounts"
            columns={['Company', 'What it does for us', 'Data', 'Location']}
            rows={[
              [
                'Cloudflare, Inc.',
                'Hosts the dashboard, API and processing; stores documents and outputs.',
                'Documents, outputs, account data',
                'Storage in eastern North America; requests served on its global network',
              ],
              [
                'Amazon Web Services, Inc.',
                'Encryption keys, the write-once evidence archive, and AI models through Amazon Bedrock.',
                'Evidence packs, the parts of documents sent to AI models',
                'United States (us-east-1 and US inference)',
              ],
              [
                'Neon (Databricks, Inc.)',
                'Managed database.',
                'Account data, document details, audit log',
                'United States (AWS us-east-1)',
              ],
            ]}
          />
          <p>
            The AI models are Anthropic&apos;s Claude models, run by Amazon
            inside Amazon Bedrock. Anthropic does not receive customer content,
            and customer content is not used to train models.
          </p>

          <h2 id="business">Billing and communication</h2>
          <LegalTable
            caption="Subprocessors that handle billing and contact information"
            columns={['Company', 'What it does for us', 'Data', 'Location']}
            rows={[
              [
                'Stripe, Inc.',
                'Payments and invoices.',
                'Billing contacts and payment details',
                'United States',
              ],
              [
                'Attio Ltd.',
                'Our record of sales conversations.',
                'Contact details from our forms',
                'Attio’s hosting regions',
              ],
              [
                'Cloudflare, Inc.',
                'Sends our email.',
                'Email addresses and message content',
                'Global network',
              ],
            ]}
          />

          <h2 id="changes">Changes to this list</h2>
          <p>
            We will update this page, and email customers who ask to be told, at
            least 30 days before a new subprocessor starts handling customer
            content. If you object on reasonable data protection grounds, tell
            us within that time and we will work with you on an alternative; if
            there is none, you may end the affected service and get a refund of
            prepaid fees for it. To be told of changes, email{' '}
            <a
              href={`mailto:${SITE.contactEmail}?subject=Subprocessor%20updates`}
            >
              {SITE.contactEmail}
            </a>
            .
          </p>
        </article>
      </Container>
    </>
  );
}
