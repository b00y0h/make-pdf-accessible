/**
 * The product mark: a sheet of paper with a seal on it, the document and the
 * proof. The same drawing as the marketing site's Wordmark
 * (apps/marketing/src/components/Wordmark.tsx), with its brand colours.
 */
export function Mark({ className = 'h-7 w-7' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 32 32"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M6.5 3.5h13l6 6v19h-19z"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <path
        d="M19.5 3.5v6h6"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <circle cx="22" cy="23" r="7" fill="#1f6457" />
      <path
        d="m18.8 23 2.2 2.2 4.2-4.4"
        fill="none"
        stroke="#ffffff"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export const PRODUCT_NAME = 'Make PDF Accessible';
