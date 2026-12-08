import { PdfCheckForm } from 'mpa-marketing';

export const Default = () => (
  <div className="max-w-3xl">
    <PdfCheckForm />
    <p className="mt-10 max-w-copy text-[0.9375rem] text-muted">
      Files are scanned for malware, kept only long enough to run the check, and
      deleted within 24 hours. Do not upload documents containing personal data;
      sign in to process those under a data processing agreement.
    </p>
  </div>
);
