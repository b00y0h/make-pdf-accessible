import type { Metadata } from 'next';
import { Container } from '@/components/Container';
import { DraftNotice } from '@/components/LegalTable';
import { PageHeader } from '@/components/PageHeader';
import { SITE } from '@/content/site';

export const metadata: Metadata = {
  title: 'Terms of service',
  description:
    'The terms for using Make PDF Accessible: accounts, your content and outputs, AI features, what we do and do not promise about accessibility law, fees, liability, and public-entity terms.',
};

const UPDATED = 'December 8, 2026';

// Draft for counsel (docs/LEGAL-REVIEW.md L11, L5, L10, L22). Positions follow common
// B2B SaaS practice for accessibility vendors; counsel decides the final ones.
export default function TermsPage() {
  return (
    <>
      <PageHeader
        title="Terms of service"
        lede="The terms for using our website, dashboard, API, crawler and integrations."
      />
      <Container className="py-16 lg:py-24">
        <article className="record-copy max-w-copy">
          <DraftNotice updated={UPDATED} />

          <h2 id="summary">The short version</h2>
          <ul>
            <li>
              You own your documents and the accessible versions we make of
              them. We use them only to provide the service to you.
            </li>
            <li>
              We work to make every document accessible and show you the
              evidence, but we cannot guarantee that you comply with any law.
              You stay responsible for reviewing results, including anything AI
              wrote.
            </li>
            <li>
              A signed agreement or order form with us comes first; these terms
              fill the gaps. Public entities get the adjustments in{' '}
              <a href="#public-entities">section 15</a>.
            </li>
          </ul>

          <h2 id="agreement">1. These terms and your agreement</h2>
          <p>
            These terms apply when you use Make PDF Accessible
            (&ldquo;we&rdquo;, &ldquo;us&rdquo;): this website, the dashboard,
            the API, our crawler, the free tools and our integrations (together,
            the &ldquo;service&rdquo;). If you use it for an organization, you
            confirm you may accept these terms for it, and &ldquo;you&rdquo;
            means that organization.
          </p>
          <p>
            Where documents conflict, this order applies: a signed master
            agreement or order form, then our data processing and FERPA addenda,
            then these terms, then our documentation. Terms printed on a
            purchase order do not apply.
          </p>

          <h2 id="accounts">2. Accounts and keys</h2>
          <p>
            You are responsible for your users and for keeping passwords, API
            keys and connector keys secret. Give each person their own account,
            use single sign-on where your plan includes it, and remove people
            who leave. Tell us at{' '}
            <a href={`mailto:${SITE.securityEmail}`}>{SITE.securityEmail}</a>{' '}
            right away if you think an account or key has been compromised.
          </p>

          <h2 id="service">3. The service</h2>
          <p>
            We provide the service as described in our documentation and your
            order. We may improve and change it, but we will not materially
            reduce what a paid plan includes during its term. Free tools, such
            as the free PDF check and free website report, and features marked
            beta or preview are offered as they are, may have limits, and may
            change or end at any time.
          </p>

          <h2 id="content">4. Your content and the outputs</h2>
          <ul>
            <li>
              <strong>You own it.</strong> The documents, pages and other
              material you send us or let us crawl (&ldquo;your content&rdquo;)
              stay yours. So do the accessible PDFs, HTML versions, alternative
              text and reports we make from them (&ldquo;outputs&rdquo;), once
              any fees for them are paid.
            </li>
            <li>
              <strong>Our permission to use it.</strong> You give us permission
              to store, copy, process and change your content, make outputs from
              it, and publish outputs to the sites and systems you connect, only
              as needed to provide and support the service for you. That
              permission ends when your content is deleted, except for evidence
              packs under retention.
            </li>
            <li>
              <strong>Your rights to send it.</strong> You confirm you have the
              rights and consents needed to send us your content and to have it
              made accessible and published, and that doing so does not break
              any law or anyone else&apos;s rights.
            </li>
            <li>
              <strong>Service data.</strong> We may use information about how
              the service runs (for example error rates and processing times),
              without your content in it and without identifying you, to operate
              and improve the service.
            </li>
          </ul>
          <p>
            Our <a href="/privacy/">privacy policy</a> and, where signed, our
            data processing and FERPA addenda describe how we protect your
            content.
          </p>

          <h2 id="ai">5. AI features</h2>
          <p>
            Some steps use AI models, such as writing alternative text and
            checking reading order. Customer content is never used to train
            models. AI results can be incomplete or wrong, including in ways
            that affect accessibility, so you are responsible for reviewing them
            before you publish them, unless your plan includes our human review.
            The models we use and where they run are on our{' '}
            <a href="/subprocessors/">subprocessors page</a>.
          </p>

          <h2 id="compliance">6. What we do and do not promise</h2>
          <p>
            We check every document against recognized standards, such as PDF/UA
            and WCAG, and give you an evidence pack showing what was checked,
            what passed and what failed. Whether your organization complies with
            the ADA, Section 504, Section 508 or any other law depends on your
            circumstances, and much of it is outside our control. So we do not
            promise that using the service makes you compliant with any law, and
            nothing we provide is legal advice.
          </p>

          <h2 id="use">7. Acceptable use</h2>
          <p>You must not, and must not let anyone else:</p>
          <ul>
            <li>use the service to break the law or anyone&apos;s rights;</li>
            <li>
              send content you have no right to send, or malware, or content
              designed to manipulate our AI models;
            </li>
            <li>
              probe, attack or overload the service, or get around its security,
              limits or billing;
            </li>
            <li>
              ask us to crawl or report on a website in order to harass its
              owner, or misrepresent our reports as an endorsement or
              certification;
            </li>
            <li>
              resell the service, or copy it to build a competing product,
              except as your agreement allows.
            </li>
          </ul>

          <h2 id="integrations">8. Integrations and other services</h2>
          <p>
            When you connect a website, content management system or learning
            platform, you authorize us to read from it and, if you choose,
            publish outputs to it, using the access you give us. You are
            responsible for that system and its terms. The WordPress plugin and
            Drupal module are open source under the GNU General Public License;
            the service they connect to is covered by these terms.
          </p>

          <h2 id="fees">9. Fees and payment</h2>
          <p>
            Paid plans cost what your order form or our{' '}
            <a href="/pricing/">pricing page</a> shows. Unless your order says
            otherwise, fees are billed in advance, payable within 30 days of
            invoice, and non-refundable except as these terms state. Prices do
            not include taxes; tax-exempt institutions should send us their
            exemption certificate. Subscriptions renew for the same term unless
            either side gives notice at least 30 days before the end, and we
            will tell you of any price change at least 60 days before a renewal.
            If an invoice is more than 30 days overdue, we may suspend the
            service after giving you 10 days&apos; notice.
          </p>

          <h2 id="confidentiality">10. Confidentiality</h2>
          <p>
            Each of us will protect the other&apos;s non-public information with
            at least reasonable care, use it only for this relationship, and
            share it only with people who need it and are bound to protect it.
            This does not cover information that is public, already known, or
            independently developed, or that the law requires a party to
            disclose, including under public records laws.
          </p>

          <h2 id="warranties">11. Warranties and disclaimers</h2>
          <p>
            We promise that the paid service will perform materially as our
            documentation describes, and that we will not knowingly introduce
            malware. If it does not, tell us and we will fix it; if we cannot
            within 30 days, you may end the affected subscription and get a
            refund of prepaid fees for the rest of its term. Otherwise, and to
            the extent the law allows, the service is provided &ldquo;as
            is&rdquo; without other warranties, express or implied.
          </p>

          <h2 id="indemnity">12. Claims by others</h2>
          <p>
            We will defend you against a third-party claim that the service, as
            we provide it, infringes their intellectual property, and pay the
            resulting damages and costs. This does not cover your content,
            changes you make, or combinations with things we did not provide.
            Unless you are a public entity that the law prevents from doing so,
            you will do the same for us against third-party claims about your
            content or your breach of section 7.
          </p>

          <h2 id="liability">13. Limits on liability</h2>
          <p>
            To the extent the law allows, neither of us is liable for indirect,
            incidental, special or consequential damages, or for lost profits,
            revenue or data, and each party&apos;s total liability is limited to
            the fees you paid or owed for the service in the 12 months before
            the claim. These limits do not apply to your payment obligations,
            either party&apos;s defense obligations in section 12, breach of
            confidentiality or data protection obligations, or gross negligence,
            fraud or willful misconduct.
          </p>

          <h2 id="termination">14. Ending the service</h2>
          <ul>
            <li>
              Either of us may end an agreement if the other materially breaches
              it and does not fix the breach within 30 days of notice.
            </li>
            <li>
              We may suspend access immediately if your use threatens the
              security or operation of the service, and will restore it once the
              problem is resolved.
            </li>
            <li>
              After an agreement ends, you have 30 days to export your content
              and outputs. We then delete them as our privacy policy describes,
              except evidence packs, which are kept until their retention period
              ends and then expire.
            </li>
          </ul>

          <h2 id="public-entities">15. Public entities</h2>
          <p>
            If you are a public college or university, a state or local
            government, or another public body:
          </p>
          <ul>
            <li>
              The law of your state governs, and disputes go to the courts your
              law requires.
            </li>
            <li>
              Any term that your law does not allow you to accept, such as an
              indemnity, automatic renewal or a limit on your liability, applies
              to you only to the extent your law allows.
            </li>
            <li>
              If the funds for a future fiscal year are not appropriated, you
              may end the agreement at the end of the funded period by giving us
              written notice.
            </li>
            <li>
              We understand that our agreement and documents you hold may be
              subject to public records laws. Please let us know before
              releasing anything we marked confidential so we can seek
              protection.
            </li>
          </ul>

          <h2 id="changes">16. Changes to these terms</h2>
          <p>
            We may update these terms and will post the new version here with
            its date. For paid subscriptions, a change that materially reduces
            your rights takes effect at your next renewal, or earlier only with
            your agreement. We will email account owners at least 30 days before
            any material change.
          </p>

          <h2 id="general">17. General</h2>
          <p>
            Unless section 15 applies, these terms are governed by the laws of
            the state where Make PDF Accessible is organized. Neither of us may
            assign the agreement without the other&apos;s consent, except to a
            successor to its business. Neither of us is responsible for delays
            caused by events outside reasonable control. If a term is found
            unenforceable, the rest still applies. Notices to us go to{' '}
            <a href={`mailto:${SITE.contactEmail}?subject=Legal%20notice`}>
              {SITE.contactEmail}
            </a>
            .
          </p>

          <h2 id="contact">18. Contact</h2>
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
