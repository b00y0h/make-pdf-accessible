import type { Metadata } from 'next';
import { PageHeader } from '@/components/PageHeader';
import { Section } from '@/components/Section';
import { SITE } from '@/content/site';

export const metadata: Metadata = {
  title: 'Security',
  description:
    'How Make PDF Accessible is designed to protect documents: hosting, encryption, tenant isolation, access control and audit, each to be confirmed in our security review before launch.',
};

const SECTIONS = [
  {
    title: 'Architecture',
    body: 'Designed to run the application and storage on Cloudflare, with encryption keys, the evidence archive and AI models on AWS (AWS KMS, an Object-Locked Amazon S3 bucket and Amazon Bedrock). No public storage buckets, and infrastructure defined as code and reviewed before every change. Where data is processed, including whether it stays in the United States, will be confirmed in our security review before launch.',
  },
  {
    title: 'Encryption',
    body: 'Designed to encrypt all data in transit with TLS 1.2 or later and at rest under AWS KMS keys. Each customer tier is planned to have its own key; System-tier customers can be offered a dedicated key or a dedicated deployment.',
  },
  {
    title: 'Tenant isolation',
    body: 'Designed so every record and object carries the owning institution, and isolation is enforced by the platform, not by application code alone: database row-level security, storage credentials scoped to each institution, and per-tenant encryption context.',
  },
  {
    title: 'Identity and access',
    body: 'Single sign-on through your SAML or OpenID Connect identity provider is planned for Campus and System plans. Designed with multi-factor authentication for local privileged accounts, role-based permissions, scoped API keys, and an audit log of every change.',
  },
  {
    title: 'AI models',
    body: 'Alternative text and semantic checks are designed to use Anthropic Claude models on Amazon Bedrock. Your content is not used to train models, and the model and prompt version that produced each result will be recorded in the evidence pack.',
  },
  {
    title: 'Retention and deletion',
    body: 'Designed to keep originals and outputs for the life of the subscription and delete them on request or termination, and to keep evidence packs for the retention period you choose. A deletion certificate is planned.',
  },
  {
    title: 'Operations',
    body: 'Designed with production in its own cloud accounts, apart from development and staging; AWS deployments through short-lived federated credentials; dependency, container and infrastructure scanning on every change; and backups with a tested restore procedure.',
  },
];

export default function SecurityPage() {
  return (
    <>
      <PageHeader
        title="Security"
        lede="A summary for security reviewers. The full whitepaper, HECVAT and policies are available on request."
      />

      <Section
        id="controls"
        title="Controls"
        lede="How the platform is designed. Each control is a design commitment, to be confirmed in our security review before launch."
        layout="split"
      >
        <dl className="divide-y divide-line border-y border-line">
          {SECTIONS.map((section) => (
            <div
              key={section.title}
              className="grid gap-2 py-7 md:grid-cols-[13rem_1fr] md:gap-10"
            >
              <dt className="font-display text-[1.3125rem] font-medium leading-snug">
                {section.title}
              </dt>
              <dd className="text-muted">{section.body}</dd>
            </div>
          ))}
        </dl>
      </Section>

      <Section
        id="disclosure"
        title="Responsible disclosure"
        tone="surface"
        layout="split"
      >
        <p className="max-w-copy">
          Report vulnerabilities to{' '}
          <a href={`mailto:${SITE.securityEmail}`} className="text-link">
            {SITE.securityEmail}
          </a>
          . We acknowledge within two business days, keep you informed, and do
          not pursue legal action against good-faith research that respects user
          privacy and availability.
        </p>
      </Section>
    </>
  );
}
