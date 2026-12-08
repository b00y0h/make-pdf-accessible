import type { Metadata } from 'next';
import { Container } from '@/components/Container';
import { PageHeader } from '@/components/PageHeader';
import { SITE } from '@/content/site';

export const metadata: Metadata = {
  title: 'Privacy policy',
  description:
    'What Make PDF Accessible collects through this website, the product and the WordPress plugin, why, who processes it, and how to reach us about it.',
};

// Interim policy, in plain language, until counsel's version replaces it
// (docs/LEGAL-REVIEW.md, L12). Keep it to what the product does today.
export default function PrivacyPage() {
  return (
    <>
      <PageHeader
        title="Privacy policy"
        lede="What we collect, why, who processes it for us, and how to reach us about it."
      />
      <Container className="py-16 lg:py-24">
        <article className="record-copy max-w-copy">
          <p>
            <strong>Interim policy, last updated December 8, 2026.</strong> A
            fuller policy reviewed by counsel will replace it; we will note the
            change on this page.
          </p>
          <p>
            In this policy, &ldquo;we&rdquo; means Make PDF Accessible, the
            company that runs this website, the dashboard, the API and the
            WordPress plugin&apos;s service.
          </p>

          <h2>What we collect</h2>
          <ul>
            <li>
              <strong>Forms on this website.</strong> When you request a pilot,
              a website report or contact us, we keep what you type: your name,
              email address, organization, website and message.
            </li>
            <li>
              <strong>Free PDF check.</strong> The file you upload, kept only
              long enough to run the check and deleted within 24 hours.
            </li>
            <li>
              <strong>Customer accounts.</strong> Your name, email address and
              organization, how you sign in, and billing details. Card payments
              are handled by our payment processor; we do not store card
              numbers.
            </li>
            <li>
              <strong>Documents you send us.</strong> The PDFs you upload or
              send from a connected site (for example through the WordPress
              plugin), the accessible versions we make, and the reports and
              evidence records about them.
            </li>
            <li>
              <strong>Public web pages we crawl.</strong> When a customer asks
              us to inventory their website, our crawler reads its public pages
              and the PDFs they link to. See <a href="/bot/">Our crawler</a>.
            </li>
            <li>
              <strong>Technical data.</strong> IP addresses and request details
              in server logs, used for security, abuse prevention and fixing
              problems.
            </li>
          </ul>

          <h2>The WordPress plugin</h2>
          <p>
            The plugin&apos;s PDF inventory and Markdown features run on your
            own server and send us nothing. Only after a site administrator
            pastes a connector key does the plugin contact our API, and then
            only to: send the PDFs you choose (or new uploads, if you turn on
            Auto-Process), with their file names; check on and download the
            results; tell us the address where a result was published, so we can
            confirm it is live; and confirm the key works. Each request carries
            the key and the plugin&apos;s version.
          </p>

          <h2>How we use it</h2>
          <ul>
            <li>To provide the service you asked for and to support you.</li>
            <li>To reply to your request and follow up about it.</li>
            <li>To bill you, keep the service secure and prevent abuse.</li>
          </ul>
          <p>
            Your documents are not used to train AI models, by us or by the
            model providers we use. We do not sell personal information or share
            it for advertising.
          </p>

          <h2>Who processes it for us</h2>
          <ul>
            <li>Cloudflare: hosting, storage, email delivery.</li>
            <li>
              Amazon Web Services: encryption keys, the evidence archive, and AI
              models through Amazon Bedrock.
            </li>
            <li>Neon: our database.</li>
            <li>Stripe: payments.</li>
            <li>Attio: our record of sales conversations.</li>
          </ul>
          <p>
            We may also disclose information when the law requires it, or to a
            buyer if the business is sold, under this policy.
          </p>

          <h2>How long we keep it</h2>
          <p>
            Documents and results are kept for the life of your subscription and
            deleted on request or when it ends. Evidence records are kept for
            the retention period agreed with you. Free-check uploads are deleted
            within 24 hours. Form submissions are kept while we are in touch
            with you and deleted on request.
          </p>

          <h2>Cookies</h2>
          <p>
            This website does not use advertising or tracking cookies. The
            dashboard uses cookies only to keep you signed in.
          </p>

          <h2>Your choices</h2>
          <p>
            You can ask us what we hold about you, to correct it or to delete
            it, by emailing{' '}
            <a href={`mailto:${SITE.contactEmail}?subject=Privacy`}>
              {SITE.contactEmail}
            </a>
            . If you are a customer&apos;s user, we may refer you to that
            customer, who controls their documents.
          </p>

          <h2>Contact</h2>
          <p>
            Questions about this policy:{' '}
            <a href={`mailto:${SITE.contactEmail}?subject=Privacy`}>
              {SITE.contactEmail}
            </a>
            .
          </p>
        </article>
      </Container>
    </>
  );
}
