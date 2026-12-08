import type { Metadata } from 'next';
import { Container } from '@/components/Container';
import { DraftNotice, LegalTable } from '@/components/LegalTable';
import { PageHeader } from '@/components/PageHeader';
import { SITE } from '@/content/site';

export const metadata: Metadata = {
  title: 'Privacy policy',
  description:
    'How Make PDF Accessible handles personal information and the documents institutions send us: what we collect, AI processing, FERPA, subprocessors, retention, and your rights.',
};

const UPDATED = 'December 8, 2026';

// Draft for counsel (docs/LEGAL-REVIEW.md L12, L3, L10, L22). Every statement here must stay
// true of the product as it runs today; change the page in the same pull request as the code.
export default function PrivacyPage() {
  const privacyMail = (
    <a href={`mailto:${SITE.contactEmail}?subject=Privacy%20request`}>
      {SITE.contactEmail}
    </a>
  );

  return (
    <>
      <PageHeader
        title="Privacy policy"
        lede="How we handle personal information, and the documents institutions trust us with."
      />
      <Container className="py-16 lg:py-24">
        <article className="record-copy max-w-copy">
          <DraftNotice updated={UPDATED} />

          <h2 id="summary">The short version</h2>
          <ul>
            <li>
              <strong>Your documents are yours.</strong> We process the
              documents an institution sends us only to make them accessible for
              that institution, under its instructions.
            </li>
            <li>
              <strong>No model training, no selling.</strong> Customer documents
              are never used to train AI models, by us or by our model
              providers. We do not sell personal information or use it for
              targeted advertising.
            </li>
            <li>
              <strong>Student records stay protected.</strong> When documents
              contain education records, we act under the institution&apos;s
              direct control, as FERPA allows for a school official.
            </li>
            <li>
              <strong>We tell you who helps us.</strong> Every company that
              processes customer data for us is on our{' '}
              <a href="/subprocessors/">subprocessors page</a>.
            </li>
            <li>
              <strong>You can ask.</strong> Email {privacyMail} to see, correct
              or delete information about you.
            </li>
          </ul>

          <h2 id="scope">Who we are and what this covers</h2>
          <p>
            Make PDF Accessible (&ldquo;we&rdquo;, &ldquo;us&rdquo;) helps
            colleges, universities, public agencies and other organizations find
            the documents on their websites, make them accessible, publish them
            back and keep a record of the work. This policy covers this website,
            our dashboard and API, our crawler, and our integrations such as the
            WordPress plugin.
          </p>
          <p>We handle personal information in two different roles:</p>
          <ul>
            <li>
              <strong>For our customers (as a service provider).</strong> The
              documents, websites and user accounts of an institution that
              subscribes are its data. We process them on its behalf and under
              our agreement with it, including any data processing or FERPA
              addendum. If you are a student, employee or member of the public
              whose information is in an institution&apos;s documents, that
              institution decides how it is used; please contact it first, and
              we will help it respond.
            </li>
            <li>
              <strong>For ourselves (as a business).</strong> Information about
              visitors to this website, people who request a pilot or a free
              report, and our customers&apos; contacts for billing and support.
              This policy describes how we use it.
            </li>
          </ul>

          <h2 id="collect">What we collect</h2>
          <LegalTable
            caption="Information we collect, where it comes from and why"
            columns={['What', 'Examples', 'Why we use it']}
            rows={[
              [
                'Form submissions',
                'Name, work email, organization, website, role, message, and your consent choices on the pilot, free report and contact forms.',
                'To answer you, send the report you asked for, and follow up about it.',
              ],
              [
                'Free PDF check uploads',
                'The PDF you upload and the check results.',
                'To run the check. Deleted within 24 hours.',
              ],
              [
                'Account information',
                'Names, email addresses, roles, sign-in method (including your single sign-on provider), API and connector keys (stored hashed).',
                'To give the right people access and keep accounts secure.',
              ],
              [
                'Customer content',
                'Documents an institution uploads or sends from its sites, the accessible versions and HTML pages we make, alt text, reports, review notes and evidence packs.',
                'To provide the service to that institution, and for nothing else.',
              ],
              [
                'Website inventories',
                'Public pages and PDFs our crawler finds on a site a customer asks us to inventory, and facts about each document (title, size, tags, links).',
                'To build the inventory and remediation plan the customer asked for.',
              ],
              [
                'Billing information',
                'Billing contact, plan, invoices and payment status. Card details go straight to our payment processor; we never see or store full card numbers.',
                'To charge for the service and keep financial records.',
              ],
              [
                'Audit and security records',
                'Who did what and when in the dashboard, IP address and browser, and server logs.',
                'To keep the service secure, investigate problems, and give customers an audit trail.',
              ],
            ]}
          />
          <p>
            We collect only what the service needs. We do not ask for, and ask
            customers not to upload, special categories of information that a
            document does not need to be made accessible.
          </p>

          <h2 id="students">Student records and FERPA</h2>
          <p>
            Course materials, forms and other documents can contain education
            records protected by the Family Educational Rights and Privacy Act
            (FERPA). When an institution sends us such documents:
          </p>
          <ul>
            <li>
              We act as a school official with a legitimate educational
              interest, under the institution&apos;s direct control, as set out
              in our agreement with it.
            </li>
            <li>
              We use the records only to provide the service, and do not
              disclose them to anyone except the subprocessors that help us
              provide it, under written terms at least as protective as ours.
            </li>
            <li>
              We never sell student information, use it for advertising, or
              build profiles of students.
            </li>
            <li>
              At the end of the agreement, we return or delete the records as
              the agreement sets out, except evidence packs under retention (see{' '}
              <a href="#retention">How long we keep it</a>).
            </li>
          </ul>
          <p>
            A FERPA data processing addendum setting out these commitments is
            planned before our first pilot.
          </p>

          <h2 id="ai">How we use AI</h2>
          <p>
            Some steps of making a document accessible use AI models: writing
            alternative text and figure descriptions, checking reading order and
            headings, and suggesting what to do with each document in a
            remediation plan.
          </p>
          <ul>
            <li>
              The models are Anthropic&apos;s Claude models, which we run
              through Amazon Bedrock in the United States. The model provider
              does not receive your content, and Amazon does not use it to train
              models.
            </li>
            <li>
              Neither we nor our providers use customer content to train or
              improve AI models.
            </li>
            <li>
              Every evidence pack records which model and prompt version
              produced each AI result.
            </li>
            <li>
              AI results can be wrong. Customers review them in the dashboard,
              and the verified tier adds a review by a certified accessibility
              professional.
            </li>
          </ul>

          <h2 id="crawler">Our crawler and free website reports</h2>
          <p>
            Our crawler, which identifies itself as{' '}
            <code>{SITE.crawlerUserAgent}</code>, reads only public pages,
            follows robots.txt and limits its request rate. It records facts
            about the documents it finds; documents are fetched to be analyzed
            and not kept unless a customer asks us to remediate them. See{' '}
            <a href="/bot/">Our crawler</a> for details and how to contact us
            about it.
          </p>

          <h2 id="integrations">The WordPress plugin and other integrations</h2>
          <p>
            Our WordPress plugin&apos;s PDF inventory and Markdown features run
            on the site&apos;s own server and send us nothing. Only after a site
            administrator pastes a connector key does the plugin contact our
            API, and then only to send the PDFs the administrator chooses (or
            new uploads, if Auto-Process is turned on) with their file names, to
            check on and download the results, to tell us where a result was
            published so we can confirm it is live, and to confirm the key
            works. Other integrations, such as our Drupal module, work the same
            way.
          </p>

          <h2 id="sharing">Who we share it with</h2>
          <ul>
            <li>
              <strong>Subprocessors</strong> that host, store or process data
              for us, under written data protection terms. They are listed, with
              what each does and where, on our{' '}
              <a href="/subprocessors/">subprocessors page</a>.
            </li>
            <li>
              <strong>Your institution</strong>, if you use the service through
              one: its administrators can see your activity in its account.
            </li>
            <li>
              <strong>When the law requires it.</strong> If we receive a legal
              demand for a customer&apos;s data, we will tell the customer first
              unless the law forbids it, and disclose no more than required.
            </li>
            <li>
              <strong>If our business changes hands</strong>, to the new owner,
              who must keep honoring this policy and our customer agreements.
            </li>
          </ul>
          <p>
            We do not sell personal information, and we do not share it for
            cross-context behavioral advertising.
          </p>

          <h2 id="retention">How long we keep it</h2>
          <LegalTable
            caption="Retention periods"
            columns={['Information', 'How long']}
            rows={[
              [
                'Customer documents and outputs',
                'For the life of the subscription. Deleted within 24 hours when a customer deletes them, and at the end of the agreement after the export period it sets.',
              ],
              [
                'Evidence packs',
                'For the retention period the customer chooses, 3 years by default and up to 7. Packs are stored write-once so they can serve as proof, which means nobody, including us, can delete them early; deleted documents are marked as such and the pack expires at the end of its period.',
              ],
              [
                'Audit log',
                '7 years, so it can support complaints and audits.',
              ],
              ['Free PDF check uploads', 'Deleted within 24 hours.'],
              [
                'Form submissions and sales contacts',
                'While we are in touch with you, then up to 2 years, or until you ask us to delete them.',
              ],
              [
                'Billing records',
                'As long as tax and accounting law requires.',
              ],
            ]}
          />

          <h2 id="security">How we protect it</h2>
          <p>
            Data is encrypted in transit and at rest, each institution&apos;s
            data is isolated from every other&apos;s, access is limited to the
            people who need it, and every change is logged. See our{' '}
            <a href="/security/">security overview</a>. If a breach affects your
            data, we will notify the affected customers without undue delay and
            within the time their agreement sets, and help them meet their own
            notice duties.
          </p>

          <h2 id="location">Where your data is</h2>
          <p>
            Our database, evidence archive and AI processing are in the United
            States, and document storage is placed in eastern North America. Our
            hosting provider runs parts of the service on its global network, so
            a request may be handled close to where it is made. We do not
            currently offer the service outside the United States.
          </p>

          <h2 id="cookies">Cookies</h2>
          <p>
            This website uses no advertising or tracking cookies. We measure
            visits with Cloudflare Web Analytics, which sets no cookies and
            collects no personal information. The dashboard uses only the
            cookies needed to keep you signed in securely.
          </p>

          <h2 id="rights">Your rights and choices</h2>
          <ul>
            <li>
              You can ask to see, correct, download or delete the personal
              information we hold about you, and stop marketing emails at any
              time with the unsubscribe link or by writing to us.
            </li>
            <li>
              Depending on your state, privacy laws may give you more rights; we
              honor these requests for everyone, wherever they live. We will not
              treat you differently for using them. You can use an authorized
              agent, and if we decline a request you can ask us to reconsider.
            </li>
            <li>
              If your information is in an institution&apos;s documents, we will
              pass your request to that institution and help it respond.
            </li>
          </ul>
          <p>
            Email {privacyMail}. We will confirm who you are before we act, and
            answer within 30 days.
          </p>

          <h2 id="children">Children</h2>
          <p>
            Our website and dashboard are for adults working for institutions.
            We do not knowingly collect information directly from children under
            13. Information about younger students reaches us only inside
            documents a school sends us, under its agreement with us.
          </p>

          <h2 id="changes">Changes to this policy</h2>
          <p>
            We will post any change here with a new date. If a change affects
            how we handle customer data, we will email customers at least 30
            days before it takes effect.
          </p>

          <h2 id="contact">Contact</h2>
          <p>Questions, requests or complaints about privacy: {privacyMail}.</p>
        </article>
      </Container>
    </>
  );
}
