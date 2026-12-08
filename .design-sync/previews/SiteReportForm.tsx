import { SiteReportForm } from 'mpa-marketing';

export const FreeReportCard = () => (
  <div className="max-w-xl rounded-sm border border-line p-6 shadow-[0_30px_60px_-36px_rgb(20_32_44/0.35)] sm:p-8">
    <h2 className="text-[1.75rem] leading-tight">Request your report</h2>
    <div className="mt-5">
      <SiteReportForm />
    </div>
  </div>
);

export const HomepageCard = () => (
  <div className="max-w-xl rounded-sm border border-line p-6 sm:p-8">
    <h3 className="font-display text-[1.5rem] font-medium leading-tight">
      Free website report
    </h3>
    <div className="mt-5">
      <SiteReportForm />
    </div>
  </div>
);
