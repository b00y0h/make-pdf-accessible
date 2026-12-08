import type { Metadata } from 'next';
import { Container } from '@/components/Container';
import { PageHeader } from '@/components/PageHeader';
import { SITE } from '@/content/site';

export const metadata: Metadata = {
  title: 'Terms of service',
  description:
    'The terms for using Make PDF Accessible: the website, the dashboard, the API and the WordPress plugin’s service.',
};

// Interim terms, in plain language, until counsel's version replaces them
// (docs/LEGAL-REVIEW.md, L11). A signed agreement with a customer takes precedence.
export default function TermsPage() {
  return (
    <>
      <PageHeader
        title="Terms of service"
        lede="The terms for using our website, dashboard, API and the WordPress plugin’s service."
      />
      <Container className="py-16 lg:py-24">
        <article className="record-copy max-w-copy">
          <p>
            <strong>Interim terms, last updated December 8, 2026.</strong>{' '}
            Fuller terms reviewed by counsel will replace them; we will note the
            change on this page. If you have signed an agreement or order form
            with us, it takes precedence over these terms.
          </p>

          <h2>The service</h2>
          <p>
            Make PDF Accessible (&ldquo;we&rdquo;) finds the documents on your
            website, makes accessible versions of them, publishes them back
            where you choose, and records what was done. By using the service
            you agree to these terms. If you use it for an organization, you
            confirm you may agree on its behalf.
          </p>

          <h2>Your account</h2>
          <p>
            Keep your sign-in and API or connector keys secret; you are
            responsible for what is done with them. Tell us at{' '}
            <a href={`mailto:${SITE.securityEmail}`}>{SITE.securityEmail}</a> if
            you think a key has leaked.
          </p>

          <h2>Your content</h2>
          <p>
            You keep ownership of the documents you send us and of the
            accessible versions we make of them. You give us permission to
            store, process and change them, and to publish them back to the
            sites you connect, only to provide the service to you. You confirm
            you have the right to send them to us. See our{' '}
            <a href="/privacy/">privacy policy</a> for how we handle them.
          </p>

          <h2>Acceptable use</h2>
          <p>
            Do not use the service to break the law, to send content you have no
            right to, to attack or overload it or other people&apos;s systems,
            or to get around its limits or security.
          </p>

          <h2>Fees</h2>
          <p>
            Paid plans are billed as shown on the{' '}
            <a href="/pricing/">pricing page</a> or in your order form. Free
            tools may change or stop at any time.
          </p>

          <h2>What we do and don&apos;t promise</h2>
          <p>
            We work to make every document accessible and report the checks it
            passed and failed. Accessibility law depends on your circumstances,
            and automated and AI-assisted work can be wrong, so you remain
            responsible for reviewing results and for your own legal
            obligations. Except as promised in a signed agreement, the service
            is provided &ldquo;as is&rdquo;, without warranties of any kind, to
            the extent the law allows.
          </p>

          <h2>Limitation of liability</h2>
          <p>
            To the extent the law allows, we are not liable for indirect or
            consequential losses, and our total liability for any claim is
            limited to what you paid us for the service in the 12 months before
            the claim.
          </p>

          <h2>Ending the service</h2>
          <p>
            You can stop using the service at any time. We may suspend or end
            access for a breach of these terms. When an account ends, we delete
            its documents as our privacy policy describes.
          </p>

          <h2>Changes</h2>
          <p>
            We may update these terms and will post the new version here with
            its date. Continuing to use the service after a change means you
            accept it.
          </p>

          <h2>Contact</h2>
          <p>
            Questions about these terms:{' '}
            <a href={`mailto:${SITE.contactEmail}?subject=Terms`}>
              {SITE.contactEmail}
            </a>
            .
          </p>
        </article>
      </Container>
    </>
  );
}
