import type { Metadata } from 'next';
import Link from 'next/link';
import { EvidenceRecord } from '@/components/EvidenceRecord';
import { PageHeader } from '@/components/PageHeader';
import { Section } from '@/components/Section';

export const metadata: Metadata = {
  title: 'Evidence packs',
  description:
    'What the evidence pack for each document holds: the decision, the validator report, element-level checks, reviewer sign-off and a signed manifest you can verify yourself.',
  alternates: { canonical: '/evidence/' },
};

// The files of a pack, in the order the assembler writes them
// (services/pipeline/src/mpa_pipeline/evidence/assemble.py).
const FILES = [
  {
    path: 'evidence.json',
    what: 'The record for the document: which file it was (by SHA-256), the decision made for it and the rule cited, the recipe and engine versions that produced the result, the outcome per page, and the retention date.',
  },
  {
    path: 'validator/verapdf.json',
    what: 'The full veraPDF report against PDF/UA-1, every rule checked, as the validator wrote it. HTML output carries the axe and Nu HTML Checker reports instead.',
  },
  {
    path: 'qa/elements.jsonl',
    what: 'One line per element we checked beyond the validator, such as headings, tables and reading order: the score, the finding and whether it went to a person.',
  },
  {
    path: 'review/decisions.jsonl',
    what: 'Each item a reviewer looked at: what was proposed, what they accepted or changed, who they were and when. Only present when a person reviewed the document.',
  },
  {
    path: 'timeline.jsonl',
    what: 'Every stage the document went through: received, split into pages, tagged, described, checked, merged and validated, with the time of each.',
  },
  {
    path: 'manifest.json',
    what: 'Every file above, and the output documents themselves, with SHA-256 and size.',
  },
  {
    path: 'manifest.sig',
    what: 'A signature over manifest.json made with a key held in a hardware-backed key service. Change one byte of any file and the check fails.',
  },
];

export default function EvidencePage() {
  return (
    <>
      <PageHeader
        title="Evidence packs"
        lede="Every document we process gets an evidence pack: what was decided, what was changed, what the validator said, what a person checked, and a signature that shows none of it was altered afterwards."
      />

      <Section
        id="record"
        title="One document's record"
        lede="This is how the dashboard shows a pack. The institution is fictional and the figures are illustrative."
        layout="split"
      >
        <EvidenceRecord />
      </Section>

      <Section
        id="files"
        title="What is in the pack"
        tone="surface"
        layout="split"
      >
        <dl className="divide-y divide-line border-y border-line">
          {FILES.map((file) => (
            <div
              key={file.path}
              className="grid gap-2 py-6 md:grid-cols-[15rem_1fr] md:gap-10"
            >
              <dt className="font-mono text-[0.95rem]">{file.path}</dt>
              <dd className="text-muted">{file.what}</dd>
            </div>
          ))}
        </dl>
      </Section>

      <Section id="verify" title="Checking a pack yourself" layout="split">
        <div className="grid max-w-copy gap-5">
          <p>
            Download a pack from the document&apos;s page in the dashboard. The
            zip holds the files above, the public key and a short README. You
            don&apos;t need our software to check it:
          </p>
          <ol className="grid list-decimal gap-3 pl-5">
            <li>
              Verify the signature over the manifest:
              <pre className="mt-2 overflow-x-auto rounded bg-surface p-3 text-sm">
                <code>
                  openssl dgst -sha256 -verify public-key.pem -signature
                  manifest.sig manifest.json
                </code>
              </pre>
            </li>
            <li>
              Compare the SHA-256 of each file with its entry in manifest.json.
            </li>
            <li>
              Compare the SHA-256 of the accessible PDF or web page you publish
              with its entry under artifacts/.
            </li>
          </ol>
        </div>
      </Section>

      <Section
        id="kept"
        title="How long packs are kept"
        tone="surface"
        layout="split"
      >
        <div className="grid max-w-copy gap-5">
          <p>
            The stored copy of each pack is written to storage that refuses
            changes and deletion until its retention date. You choose the
            period, from one to seven years; it can be raised later but not
            lowered. When a reviewer signs off after the first pack is written,
            their decisions go into a new revision beside it, and the first one
            stays as it was.
          </p>
          <p>
            A pack records what was done and checked. It is evidence for your
            own accessibility review, not a certificate of compliance. See{' '}
            <Link href="/accuracy/" className="text-link">
              how accurate the tagging is
            </Link>{' '}
            and the{' '}
            <Link href="/security/" className="text-link">
              security overview
            </Link>
            .
          </p>
        </div>
      </Section>
    </>
  );
}
