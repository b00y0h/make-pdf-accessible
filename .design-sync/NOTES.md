# design-sync notes: Make PDF Accessible – Marketing

The design system is the marketing site's components (`apps/marketing/src/components`), not the
dashboard's shadcn/ui kit. The owner chose this on the first sync (2026-12-07).

## How the build works

- **No dist.** `mpa-marketing` is a Next.js app with no `main`/`module`, so the converter runs in
  synth-entry mode: it bundles every `src/components/*.tsx` (`srcDir`) and finds components by
  their PascalCase exports.
- **`node .design-sync/build.mjs` (`buildCmd`) runs before every converter or driver run.** It:
  1. symlinks `apps/marketing/node_modules/mpa-marketing -> ..`. The converter locates the package
     at `<node-modules>/<pkg>`. Pass `--node-modules apps/marketing/node_modules`. `pnpm install`
     wipes the link, and build.mjs recreates it.
  2. compiles `.design-sync/tailwind.css` with the site's own Tailwind v4 (`@tailwindcss/postcss`)
     into `apps/marketing/.next/design-sync/styles.css`. That path is `cssEntry`. `cssEntry` must
     sit inside the package, and `.next/` is gitignored.
- Because of the symlink, config paths resolve from `apps/marketing/node_modules/mpa-marketing`.
  That is why `extraEntries` reads `../../../../.design-sync/shims/process-env.js`.
- `tailwind.css` imports the site's `globals.css`, scans `apps/marketing/src` and
  `.design-sync/previews`, and safelists layout glue and every token utility with
  `@source inline(...)`. A design agent's own classes therefore exist only if the site, a preview
  or the safelist uses them. Extend the safelist rather than telling the agent to avoid a class.
- **Fonts**: in the site, `next/font` self-hosts Besley and Public Sans and sets `--font-besley`
  and `--font-public-sans` on `<html>`. Outside Next, `tailwind.css` loads both from Google Fonts
  (the first `@import`, `[FONT_REMOTE]`, accepted) and defines the two variables.
- **Dark theme**: the site switches palettes with `prefers-color-scheme`. build.mjs copies that
  block from `globals.css` into `[data-theme="dark"]` at build time, so the copy never drifts.
- **`process` shim** (`.design-sync/shims/process-env.js`, first in `extraEntries`):
  `src/content/site.ts` reads `process.env.NEXT_PUBLIC_*`, and next/link reads `__NEXT_*` flags.
  Next inlines both at build time. Without the shim every card threw
  `ReferenceError: process is not defined`. With an empty env, every setting takes its production
  default.
- **next/link is the real one**, not a shim. Outside a Next router it renders a plain `<a>`, and a
  click falls through to normal navigation (`if (!router) return` in its onClick). It adds about
  450 KB of Next router utilities to the bundle. If size matters, a tsconfig `paths` alias to an
  `<a>` shim is the escape hatch.
- `usePathname()` (SiteHeader) returns null outside Next, so no nav item is marked current. The
  component already handles null.
- `CloudflareAnalytics` is excluded (`componentSrcMap: null`). It renders nothing, and designs
  must not load analytics.
- **Do not pin components in `componentSrcMap`.** A non-null entry turns off synth discovery, so
  only the pinned names would ship. `ButtonLink` (in Button.tsx) and `Mark` (in Wordmark.tsx) are
  found without pins. They just have no src-matched JSDoc.
- Wide components use `cardMode: column` with a 1280px viewport, so the `lg:` layouts (desktop
  nav, split sections) show. Forms use 900px.

- **Prop types are hand-written** (`dtsPropsFor`). Synth mode has no `.d.ts`, so every
  `<Name>Props` came out as `[key: string]: unknown`. When a component's props change in
  `apps/marketing/src/components`, update its `dtsPropsFor` entry. Zero-prop components carry a
  comment body.
- **Ochre `highlight` / `highlight-ink`** were added to the site palette on the first sync, at the
  owner's request (2026-12-07). The ochre is a sparing second accent, used as a fill only. It
  appears in the DeadlineTimeline "Today" diamond, the EvidenceRecord seal center (with an
  `highlight-ink` check), and ProcurementTable's "in progress" dot. On light backgrounds an ink
  outline is required (ochre on white is 2.1:1). The conventions header documents this.
- Previews must not use real-looking addresses at real organizations' domains (FormField uses
  `example.gov`). Story bodies must not depend on local helper components: the usage note shows
  only the story body, so a helper reads as an undefined component.
- `tokens.json`'s type section is thin. The display and sans families are `var()` chains, so the
  layout drops them and lists only the mono stack plus Besley and Public Sans by name. The
  conventions header carries the real type vocabulary.

## Environment

- `pnpm run type-check` in apps/marketing fails before and after this work:
  `TS5102: Option 'baseUrl' has been removed` (newer TypeScript). It is unrelated to the sync.
  Lint and the 119 unit tests pass.

- A root `pnpm i --frozen-lockfile` fails on `better-sqlite3` (a dashboard dependency) under
  Node 26, because node-gyp needs Python `distutils`. The marketing app's dependencies still
  install and link, and the sync needs nothing else.
- Playwright: the marketing app pins `@playwright/test` 1.65.2, which uses chromium build 1255,
  cached in `~/Library/Caches/ms-playwright`. Install `playwright@1.65.2` in `.ds-sync/`.

## Previews (all 21 authored, first sync)

- Card sizes: page-level components need tall viewports, because column cards are captured at
  the viewport height and clip below it. ArticleLayout 1280x2000, SolutionPage 1280x2600,
  ExceptionsDiagram 1280x1400 (the SVG is about 480x984), other wide ones 1280x800, forms
  900x900. LeadForm shows the bare form: with its page heading above it, the submit button fell
  below 900px.
- `preview-rebuild.mjs` (per-component) does not recompile Tailwind. A utility used only in a
  preview shows unstyled until `build.mjs` and a full build run. Mark's sizes use only `h-5`,
  `h-7` and `h-24` for that reason.
- SkipLink is `fixed` and visible only on focus. Its preview frames it with an inline
  `transform` and focuses it on mount.
- The forms (LeadForm, PdfCheckForm, SiteReportForm) show only their idle states. Sending,
  success, error, results and inline validation states all need a submit or an API call.
- Zero-prop components that render `site.ts` data (DeadlineTimeline, EvidenceRecord,
  ExceptionsDiagram, ProcurementTable, PricingCalculator, SiteFooter) have one story each,
  wrapped the way the site's pages wrap them.

## Known render warns

- `package-capture.mjs` freezes the clock at 2024-05-15. As a result, DeadlineTimeline's day
  counts and "Today" marker are off, and SiteFooter shows © 2024. Live cards use the real date.
  This is not a defect.
- EvidenceRecord is captured partway through its roughly 1.7s entrance animation
  (`.record-row` and `.record-seal`). Live, the animation finishes.
- In column mode, small cells sit at the top of tall, mostly empty cells. This is cosmetic.
- SkipLink: `[RENDER_THIN] variants render identically`, because the Hidden story is
  invisible by design. The card is `single` with `primaryStory: Focused`.
- FormField and Wordmark use `cardMode: column` after `[GRID_OVERFLOW]` (their fixed-width
  demos overflow the grid cells).
- The layout prints `[THEME_SKIPPED]` for the `prefers-color-scheme` block. This is expected:
  the same tokens are listed under `[data-theme="dark"]` by build.mjs.

## Site issues seen (not sync issues)

- SiteFooter at 1280px: the unbreakable `hello@makepdfaccessible.com` link is wider than its
  Trust column and runs past the container's right edge.

## Re-sync risks

- `tailwind.css` imports `globals.css` by relative path. Moving or renaming `globals.css` breaks
  the build.
- build.mjs finds the dark palette with a regex on
  `@media (prefers-color-scheme: dark) { :root { ... } }`. Restructuring that block fails the
  build loudly.
- The Google Fonts URL in `tailwind.css` pins the axes (Besley 400–900 with italics, Public Sans
  100–900 with italics). If the site changes fonts in `layout.tsx`, update it.
- Previews hard-code realistic copy. Components that render `src/content/site.ts` data (nav,
  deadlines, procurement) track the site automatically. Copy written in a preview does not.
