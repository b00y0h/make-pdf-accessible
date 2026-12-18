// Single source of truth for navigation, dates and prices shown on the marketing site.
// Prices mirror docs/business/BUSINESS-PLAN.md section 5; keep both in sync.

// Which environment this export is built for. Unset or empty means production, so a plain local
// build behaves like the live site; CI always sets it (dev, staging or prod). Only prod is
// indexable: every other value, a typo included, gets noindex and a Disallow-all robots.txt.
const env: string = process.env.NEXT_PUBLIC_SITE_ENV || 'prod';

export const SITE = {
  name: 'Make PDF Accessible',
  env,
  indexable: env === 'prod',
  url: process.env.NEXT_PUBLIC_SITE_URL ?? 'https://makepdfaccessible.com',
  appUrl:
    process.env.NEXT_PUBLIC_APP_URL ??
    'https://dashboard.makepdfaccessible.com',
  apiBaseUrl:
    process.env.NEXT_PUBLIC_API_BASE_URL ?? 'https://api.makepdfaccessible.com',
  // Where self-serve checkout lives (the pipeline Worker's /v1/billing routes, docs/BILLING.md).
  // Empty until that environment takes payments; the Starter button then asks for a pilot.
  checkoutBaseUrl: process.env.NEXT_PUBLIC_CHECKOUT_BASE_URL ?? '',
  tagline: 'Every document on your site, made accessible, with proof.',
  description:
    'Inventory every PDF, decide what the ADA Title II rule requires for each one, fix or convert it, publish it back, and keep an evidence pack for every document.',
  contactEmail: 'hello@makepdfaccessible.com',
  securityEmail: 'security@makepdfaccessible.com',
  crawlerUserAgent:
    'MakePDFAccessibleBot/1.0 (+https://makepdfaccessible.com/bot)',
} as const;

export const DEADLINES = {
  titleIILarge: {
    label: 'ADA Title II, entities serving 50,000+ people',
    date: '2027-04-26',
  },
  titleIISmall: {
    label: 'ADA Title II, entities under 50,000 and special districts',
    date: '2028-04-26',
  },
  hhs504: {
    label: 'HHS Section 504, recipients with 15+ employees',
    date: '2027-05-11',
  },
} as const;

export const SOLUTIONS = [
  {
    href: '/solutions/higher-ed/',
    label: 'Colleges and universities',
    short: 'Higher education',
    text: 'Public sites, department sites, library collections and every course in the LMS.',
  },
  {
    href: '/solutions/government/',
    label: 'State and local government',
    short: 'Government',
    text: 'Agendas, minutes, ordinances, permits and forms, from cities and counties to special districts.',
  },
  {
    href: '/solutions/k12/',
    label: 'School districts',
    short: 'K-12',
    text: 'Board packets, handbooks, enrollment forms and newsletters, school by school.',
  },
  {
    href: '/solutions/legal/',
    label: 'Counsel and law firms',
    short: 'Legal',
    text: 'A decision record for every document, and a signed evidence pack at launch.',
  },
] as const;

export const NAV = [
  { href: '/product/', label: 'Product' },
  { href: '/pricing/', label: 'Pricing' },
  { href: '/resources/', label: 'Resources' },
  { href: '/trust/', label: 'Trust center' },
] as const;

export const FREE_TOOLS = [
  { href: '/free-report/', label: 'Free website report' },
  { href: '/check/', label: 'Free PDF check' },
] as const;

export const FOOTER_LINKS = {
  product: [
    { href: '/product/', label: 'How it works' },
    { href: '/pdf-remediation-services/', label: 'PDF remediation services' },
    { href: '/pricing/', label: 'Pricing' },
    { href: '/free-report/', label: 'Free website report' },
    { href: '/check/', label: 'Free PDF check' },
    { href: '/pilot/', label: 'Join the pilot' },
    { href: '/resources/', label: 'Title II resources' },
    { href: '/about/', label: 'About us' },
  ],
  solutions: SOLUTIONS.map(({ href, label }) => ({ href, label })),
  trust: [
    { href: '/trust/', label: 'Trust center' },
    { href: '/evidence/', label: 'Evidence packs' },
    { href: '/accuracy/', label: 'Accuracy' },
    { href: '/accessibility/', label: 'Accessibility statement' },
    { href: '/security/', label: 'Security' },
    { href: '/bot/', label: 'Our crawler' },
    { href: '/terms/', label: 'Terms of service' },
    { href: '/privacy/', label: 'Privacy policy' },
    { href: '/subprocessors/', label: 'Subprocessors' },
  ],
} as const;

// Procurement status, stated as it is today. Shown on the home page and the trust center.
export const PROCUREMENT = [
  {
    item: 'Accessibility conformance report (VPAT 2.5) for this site',
    status:
      'Published with the first production release; audit scheduled before launch',
    state: 'scheduled',
  },
  {
    item: 'Accessibility conformance report for the dashboard',
    status: 'In progress',
    state: 'progress',
  },
  { item: 'HECVAT Full', status: 'Planned', state: 'planned' },
  {
    item: 'SOC 2 Type I',
    status: 'Planned within nine months of launch',
    state: 'planned',
  },
  {
    item: 'SOC 2 Type II',
    status: 'Planned within eighteen months of launch',
    state: 'planned',
  },
  {
    item: 'FERPA data processing addendum',
    status: 'Planned before the first pilot',
    state: 'planned',
  },
  {
    item: 'Single sign-on (SAML, Entra ID, Google)',
    status:
      'Planned for Campus and Enterprise plans; design to be confirmed in security review',
    state: 'planned',
  },
  {
    item: 'Penetration test',
    status: 'Annual, first scheduled before general availability',
    state: 'scheduled',
  },
] as const;

export type Plan = {
  id: string;
  name: string;
  price: string;
  cadence: string;
  pagesIncluded: number | null;
  overage: string | null;
  summary: string;
  features: string[];
  cta: { label: string; href: string };
};

/**
 * Where the free website report starts a real crawl the visitor can claim with an account
 * (the pipeline Worker's /v1/public/free-crawls, the same app origin as checkout). Empty where
 * the app is not live: the form then only requests the report.
 */
export function freeCrawlBase(base: string = SITE.checkoutBaseUrl): string {
  return base ? base.replace(/\/+$/, '') : '';
}

/** The Starter button: monthly checkout where this build takes payments, else a pilot request. */
export function starterCheckoutHref(
  base: string = SITE.checkoutBaseUrl
): string {
  if (!base) return '/pilot/';
  return `${base.replace(/\/+$/, '')}/v1/billing/start?plan=starter&interval=month`;
}

export const PLANS: Plan[] = [
  {
    id: 'free',
    name: 'Free',
    price: '$0',
    cadence: '',
    pagesIncluded: 50,
    overage: null,
    summary: 'Find out what you have.',
    features: [
      '50 pages to try, with an evidence pack',
      'WordPress inventory plugin',
      'One free website inventory report (we crawl up to 10,000 pages)',
      '5 single-PDF checks per day',
      'No credit card',
    ],
    cta: { label: 'Get the free report', href: '/free-report/' },
  },
  {
    id: 'starter',
    name: 'Starter',
    price: '$149',
    cadence: 'per month, or $1,490 per year',
    pagesIncluded: 1500,
    overage: '$0.95 per page',
    summary: 'Small towns, districts and offices.',
    features: [
      '1,500 automated pages per year',
      '1 domain, 3 users',
      'WordPress connector (publish-back at launch)',
      'Evidence pack for every document',
      'Email support',
    ],
    cta: { label: 'Get started', href: starterCheckoutHref() },
  },
  {
    id: 'team',
    name: 'Team',
    price: '$6,000',
    cadence: 'per year, or $550 per month',
    pagesIncluded: 7500,
    overage: '$0.90 per page',
    summary: 'A department or a mid-size city.',
    features: [
      '7,500 automated pages per year',
      '1 domain, 5 users',
      'WordPress connector (publish-back at launch)',
      'Evidence pack for every document',
      'Email support',
    ],
    cta: { label: 'Start with a pilot', href: '/pilot/' },
  },
  {
    id: 'campus',
    name: 'Campus',
    price: '$30,000',
    cadence: 'per year',
    pagesIncluded: 50000,
    overage: '$0.55 per page',
    summary: 'One institution, every site.',
    features: [
      '50,000 automated pages per year',
      'Unlimited domains',
      'A remediated PDF free with every document converted to HTML',
      'Planned: single sign-on (SAML, Entra ID, Google)',
      'Planned: Drupal and LMS (LTI 1.3) connectors',
      'API and webhooks; the Accessible Link at launch',
      'Priority queue and a 99.5% SLA',
    ],
    cta: { label: 'Start with a pilot', href: '/pilot/' },
  },
  {
    // The tier key stays `system` (renamed Enterprise 2026-12-07).
    id: 'system',
    name: 'Enterprise',
    price: 'Custom pricing',
    cadence: 'Contact us for a quote',
    pagesIncluded: 300000,
    overage: null,
    summary: 'Systems, states and large districts.',
    features: [
      '300,000+ automated pages per year',
      'Multi-institution tenancy and a named success manager',
      'A remediated PDF free with every document converted to HTML',
      '99.9% SLA, custom data processing terms',
      'Cooperative-contract pricing',
      'Optional dedicated deployment or encryption keys',
    ],
    cta: { label: 'Contact us for pricing', href: '/contact/' },
  },
];

export const PAGE_PACKS = [
  { pages: 1000, price: 900 },
  { pages: 5000, price: 4000 },
  { pages: 25000, price: 17500 },
] as const;

export const VERIFIED_TIER = {
  flagged: { label: 'Human review of flagged elements', price: 3.5 },
  full: { label: 'Full human review, every page', price: 7.0 },
  complex: {
    label: 'Complex pages: math (MathML), fillable forms, dense tables',
    price: 15.0,
  },
  turnaround: '5 business days',
} as const;

export const INVENTORY_ENGAGEMENT = {
  price: 2500,
  smallSitePrice: 750,
  unit: 'per domain',
  includes:
    'Crawl, triage plan, cost estimate, quarterly re-crawl. $750 for a site with fewer than 1,000 PDFs. Credited to any plan.',
} as const;

// Per-page rates used by the calculator, in dollars.
export const CALCULATOR_RATES = {
  automatedLow: 0.55,
  automatedHigh: 0.95,
  verifiedFlagged: 3.5,
  manualLow: 2.5,
  manualHigh: 12.0,
} as const;

export const STAGES = [
  {
    name: 'Inventory',
    text: 'Crawl your sites, read your CMS media libraries and import scanner exports, with LMS courses planned. Every PDF, with pages, owner, links and usage.',
  },
  {
    name: 'Triage',
    text: 'Apply the rule to each document: delete, archive, convert to HTML, remediate as PDF, or send to review. Each decision has a rationale and a price.',
  },
  {
    name: 'Remediate or convert',
    text: 'Page-parallel remediation with licensed tagging engines, or semantic HTML for text-heavy documents. Independent PDF/UA validation is planned for launch.',
  },
  {
    name: 'Publish',
    text: 'Planned for launch: the result goes back where people find it, in WordPress, Drupal, the LMS, or an Accessible Link for any URL, with redirects and the original kept.',
  },
  {
    name: 'Prove',
    text: 'An evidence pack per document: validator output, semantic checks, reviewer sign-off, tool versions, timestamps. Signed at launch.',
  },
  {
    name: 'Maintain',
    text: 'New uploads are handled automatically, sites are re-crawled on a schedule, and drift is reported before anyone complains.',
  },
] as const;

// The link preview card (og:image and twitter:image) for every page. Regenerate the PNG with
// `node scripts/og-image/render.mjs` after editing scripts/og-image/og.html. A page that sets
// its own `openGraph` replaces the root one, so it must list this image again.
export const SHARE_IMAGE = {
  url: '/social/share-card.png',
  width: 1200,
  height: 630,
  type: 'image/png',
  alt: 'Make PDF Accessible: every PDF on your site, made accessible, with proof. A tagged document with headings, alt text and a table, marked PDF/UA passed and veraPDF validated.',
} as const;
