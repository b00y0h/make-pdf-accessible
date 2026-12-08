// The marketing components read NEXT_PUBLIC_* settings (src/content/site.ts) and next/link reads
// __NEXT_* flags from process.env, which Next.js inlines at build time. Outside Next there is no
// `process`, so give the bundle an empty env: every setting falls back to its production default.
// Listed first in extraEntries, so it runs before any component module.
if (typeof globalThis.process === 'undefined') {
  globalThis.process = { env: {} };
}
