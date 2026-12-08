import type { ReactNode } from 'react';

// A plain data table for the legal pages (privacy, subprocessors). The first column is the
// row header, so screen readers announce it with each cell.
export function LegalTable({
  caption,
  columns,
  rows,
}: {
  caption: string;
  columns: string[];
  rows: ReactNode[][];
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-left text-[0.9375rem]">
        <caption className="mb-2 text-left font-semibold">{caption}</caption>
        <thead>
          <tr className="border-b border-ink">
            {columns.map((column) => (
              <th key={column} scope="col" className="py-3 pr-6 font-semibold">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className="border-b border-line align-top">
              {row.map((cell, j) =>
                j === 0 ? (
                  <th key={j} scope="row" className="py-3 pr-6 font-normal">
                    {cell}
                  </th>
                ) : (
                  <td key={j} className="py-3 pr-6 text-muted">
                    {cell}
                  </td>
                )
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Every legal page says it is a draft until counsel has approved it.
export function DraftNotice({ updated }: { updated: string }) {
  return (
    <p className="border-l-4 border-accent bg-surface px-4 py-3">
      <strong>Draft pending legal review.</strong> Last updated {updated}. Our
      counsel is reviewing this page and it will change. If you have signed an
      agreement with us, that agreement governs where it differs from this page.
    </p>
  );
}
