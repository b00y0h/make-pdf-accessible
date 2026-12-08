# Make PDF Accessible – building with this system

These are the marketing site's own components (makepdfaccessible.com): civic, document-like
pages in the "patina" palette (paper, ink and verdigris), with Besley serif headings and Public
Sans text. Every component is on `window.MakePdfAccessible`.

## Setup

- No provider or wrapper is needed. `components/bundle.css` styles `body` (bg, ink, Public Sans,
  17px/1.6) and sets `h1`/`h2` in Besley, so a page is on-brand as soon as the stylesheet loads.
- Dark theme: put `data-theme="dark"` on `<html>` (or any ancestor). The same token names switch
  to the dark palette, so never hard-code hex values.
- Links are real `<a>` elements. `ButtonLink`, `Wordmark`, `SiteHeader` and `SiteFooter` point
  at the site's routes (`/pricing/`, `/pilot/`…).

## Styling idiom: Tailwind utilities on the site's tokens

Style your own layout with Tailwind classes built on these tokens. Only classes compiled into
`components/bundle.css` exist, so check there before using anything unusual.

| Family | Classes |
|---|---|
| Color (`bg-`, `text-`, `border-`) | `bg` (page), `surface` (alt band), `ink` (text), `muted` (secondary text), `line` (rules), `field` (input borders), `accent` / `accent-strong` / `accent-ink` (action fill, hover, text on accent), `highlight` / `highlight-ink` (ochre fill and the text on it), `tint`, `warn`, `ok` |
| Type | `font-display` (Besley) · `font-sans` · `text-hero` `text-headline` `text-title` `text-lede` `text-lg` `text-base` `text-sm` |
| Width | `max-w-content` (76rem page) · `max-w-copy` (38rem reading column) |
| Layout | `grid`, `sm:`/`lg:grid-cols-{1–6,12}`, `lg:col-span-{1–8,12}`, `gap-{0–24}`, `p*`/`m*`/`space-y-*` on the 0–24 scale, `flex`, `items-center`, `justify-between` |
| Helpers | `text-link` (underlined inline link) · `record-copy` (long-form prose spacing) |

House style: sharp corners (`rounded-sm`), hairline `border-line` rules instead of cards and
shadows, generous vertical rhythm (`py-16 lg:py-24`), numbers in `font-display text-accent`.
Ochre `highlight` is a sparing second accent (the timeline's "today" marker, the evidence seal,
"in progress" status dots). Use it only as a fill: `bg-highlight text-highlight-ink`, and give
a small shape on a light background an ink outline (`border border-ink`), because ochre on
white is too faint to stand alone. Never set text in ochre on `bg`. Green `accent` stays the
action color. Body text goes in `text-ink` or `text-muted` on `bg-bg`/`bg-surface`, and `text-accent-ink`
on `bg-accent`. Links stay underlined (`text-link`), never shown by color alone.

## Composing a page

Build pages from `SiteHeader`, then `PageHeader` (one h1), then `Section`s, then `SiteFooter`.
`Section` takes `id`, `title`, `lede`, `tone="surface"` and `layout="split"` (heading in a left
column at `lg`). It already wraps its content in `Container`. Use `Container` alone only for
custom full-width bands. Form inputs go inside `FormField` and use the exported `inputClass`
string. Actions use `Button` (`variant="primary" | "secondary"`) or `ButtonLink` (with `href`).

```jsx
const { SiteHeader, PageHeader, Section, ButtonLink, SiteFooter } = window.MakePdfAccessible;

<>
  <SiteHeader />
  <PageHeader title="Run a pilot on your own documents"
    lede="We take a sample of your PDFs through the whole loop and hand you the evidence.">
    <div className="flex flex-wrap gap-3">
      <ButtonLink href="/pilot/">Request a pilot</ButtonLink>
      <ButtonLink href="/pricing/" variant="secondary">See pricing</ButtonLink>
    </div>
  </PageHeader>
  <Section id="steps" title="What the pilot covers" tone="surface" layout="split">
    <ol className="grid gap-x-12 sm:grid-cols-2">
      <li className="border-t border-line py-7">
        <h3 className="font-display text-xl font-medium">Inventory</h3>
        <p className="mt-2 text-muted">Every PDF on the sites you name, counted.</p>
      </li>
    </ol>
  </Section>
  <SiteFooter />
</>
```

## Where the truth lives

- `components/bundle.css` holds every class and token. `tokens.json` and `tokens.css` hold the
  palette (light and dark), type and widths.
- `components/<Name>/README.md` has each component's usage and examples.
  `components/index.d.ts` has every `<Name>Props`.
- Content components (`DeadlineTimeline`, `EvidenceRecord`, `ExceptionsDiagram`,
  `ProcurementTable`, `PricingCalculator`) take no props. They render the site's own data, so
  place them inside a `Section` rather than rebuilding them.
