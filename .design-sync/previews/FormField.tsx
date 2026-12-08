import { FormField, inputClass } from 'mpa-marketing';

export const Default = () => (
  <div className="w-[420px]">
    <FormField id="pv-email" label="Work email">
      <input
        id="pv-email"
        type="email"
        defaultValue="accessibility@example.gov"
        className={inputClass}
      />
    </FormField>
  </div>
);

export const WithHint = () => (
  <div className="w-[420px]">
    <FormField
      id="pv-site"
      label="Institution website"
      hint="We crawl public pages only and follow your robots.txt."
    >
      <input
        id="pv-site"
        type="url"
        placeholder="www.example.edu"
        aria-describedby="pv-site-hint"
        className={inputClass}
      />
    </FormField>
  </div>
);

export const WithError = () => (
  <div className="w-[420px]">
    <FormField
      id="pv-inst"
      label="Institution"
      error="Enter the name of your college, agency or district."
    >
      <input
        id="pv-inst"
        type="text"
        aria-invalid
        aria-describedby="pv-inst-error"
        className={inputClass}
      />
    </FormField>
  </div>
);

export const Textarea = () => (
  <div className="w-[420px]">
    <FormField id="pv-msg" label="Message">
      <textarea
        id="pv-msg"
        rows={5}
        defaultValue="We have roughly 12,000 PDFs across three campus sites and need a plan before the April 2027 Title II deadline."
        className={inputClass}
      />
    </FormField>
  </div>
);
