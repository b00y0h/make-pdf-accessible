import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/PageHeader';
import { Section } from '@/components/Section';
import ACCURACY from '@/content/accuracy.json';
import { SITE } from '@/content/site';
import { formatLongDate } from '@/lib/dates';

export const metadata: Metadata = {
  title: 'Accuracy',
  description:
    'How well our tagging engine does on documents it was not built on, by document class, from the evaluation set we commit with the code.',
  alternates: { canonical: '/accuracy/' },
};

// The figures go public only after counsel has reviewed how we present them
// (docs/LEGAL-REVIEW.md, "Needed before ... /accuracy publishes its first figures"). Until then
// production shows the method only; dev and staging show the figures so they can be reviewed.
const FIGURES_REVIEWED = false;
const showFigures = FIGURES_REVIEWED || SITE.env !== 'prod';

type Row = {
  documents: number;
  pages: number;
  verapdfPassed: number;
  checksMet: number;
  checksTotal: number;
};

const percent = (met: number, total: number) =>
  total ? `${Math.round((met / total) * 100)}%` : '—';

function FiguresTable({
  caption,
  rows,
}: {
  caption: string;
  rows: { label: string; row: Row }[];
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[36rem] border-collapse text-left">
        <caption className="mb-4 text-left text-muted">{caption}</caption>
        <thead>
          <tr className="border-b border-line">
            <th scope="col" className="py-3 pr-6 font-semibold">
              Document class
            </th>
            <th scope="col" className="py-3 pr-6 font-semibold">
              Documents (pages)
            </th>
            <th scope="col" className="py-3 pr-6 font-semibold">
              Pass PDF/UA-1 in veraPDF
            </th>
            <th scope="col" className="py-3 font-semibold">
              Structure checks met
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ label, row }) => (
            <tr key={label} className="border-b border-line">
              <th scope="row" className="py-3 pr-6 font-normal">
                {label}
              </th>
              <td className="py-3 pr-6">
                {row.documents} ({row.pages})
              </td>
              <td className="py-3 pr-6">
                {row.verapdfPassed} of {row.documents}
              </td>
              <td className="py-3">
                {row.checksMet} of {row.checksTotal} (
                {percent(row.checksMet, row.checksTotal)})
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function AccuracyPage() {
  return (
    <>
      <PageHeader
        title="Accuracy"
        lede="How well our tagging engine structures documents it was not built on, by document class. The figures come from an evaluation set we commit with the code, and we update this page each month."
      />

      {showFigures ? (
        <Section
          id="figures"
          title="Latest results"
          lede={`Evaluation run of ${formatLongDate(ACCURACY.generated)}, engine version ${ACCURACY.engineVersion}, validated with ${ACCURACY.validator}.`}
          layout="split"
        >
          {!FIGURES_REVIEWED ? (
            <p className="mb-8 max-w-copy border-l-4 border-accent pl-4">
              Preview: these figures are shown on this test site only, until
              they have been reviewed for publication.
            </p>
          ) : null}
          <FiguresTable
            caption={`Documents not used to build the engine (${ACCURACY.all.documents} documents; ${ACCURACY.tunedLeftOut} that were used to tune it are left out).`}
            rows={[
              ...ACCURACY.classes.map((c) => ({ label: c.label, row: c })),
              { label: 'All of these', row: ACCURACY.all },
              {
                label: 'Held out (the row to trust)',
                row: ACCURACY.heldOut,
              },
            ]}
          />
          <p className="mt-6 max-w-copy text-muted">
            Held-out documents had their expectations written before any engine
            ran on them, and nobody looked at their results while making the
            change being scored.
          </p>
        </Section>
      ) : (
        <Section id="figures" title="Latest results" layout="split">
          <p className="max-w-copy">
            Our first figures are being reviewed before we publish them. The
            method below is what they will follow. If you are evaluating us now,{' '}
            <Link href="/contact/" className="text-link">
              ask us
            </Link>{' '}
            and we will walk you through the current results and the documents
            behind them.
          </p>
        </Section>
      )}

      <Section id="method" title="How we measure" tone="surface" layout="split">
        <div className="grid max-w-copy gap-5">
          <p>
            The evaluation set is real public documents: government reports,
            statistical tables, court transcripts, forms, slides, lecture notes
            and scanned pages. Each one may be redistributed, and each has
            hand-written expectations: the headings a reader should find, the
            reading order of a few anchor phrases, how many tables, lists,
            figures and links there are, which cells are headers, and which
            running heads should be left out of the reading order.
          </p>
          <p>
            We tag every document with the engine, read the structure back out
            of the tagged file and count the expectations it meets. Separately,
            we run veraPDF against PDF/UA-1, the part of the standard a machine
            can check.
          </p>
          <p>
            Continuous integration runs the same evaluation on every change to
            the engine and fails it if any document meets fewer checks than
            before.
          </p>
        </div>
      </Section>

      <Section id="reading" title="Reading the figures" layout="split">
        <ul className="grid max-w-copy list-disc gap-4 pl-5">
          <li>
            A veraPDF pass is necessary, not sufficient. It passes a document
            whose reading order is wrong or whose table is tagged as paragraphs.
            The structure checks are there for that reason.
          </li>
          <li>
            Figure descriptions in this run are placeholders that a reviewer
            must replace, so a pass on figures means a description is present,
            not that it is good. Descriptions are written and checked in a
            separate step, with every low-confidence result sent to a person.
          </li>
          <li>
            Scanned pages pass veraPDF here only because each page becomes one
            figure. Their text comes from the OCR step, which this evaluation
            does not score, so their structure figures are low by design.
          </li>
          <li>
            The set is small. One document moves a class by several points, so
            treat the classes as a direction, not a guarantee for your files.
            Every job also gets its own validation and evidence pack: see{' '}
            <Link href="/evidence/" className="text-link">
              what an evidence pack holds
            </Link>
            .
          </li>
        </ul>
      </Section>
    </>
  );
}
