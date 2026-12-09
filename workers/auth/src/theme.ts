// The look shared by the hosted pages (sign-in, account, claim): the marketing site's colours
// and mark (apps/marketing globals.css, Wordmark.tsx), with system fonts so nothing is loaded
// from elsewhere.

export const STYLE = `
  :root {
    color-scheme: light dark;
    --ink: #14202c; --muted: #4a5a66; --line: #d5dedb; --paper: #ffffff; --wash: #f4f7f6;
    --accent: #1f6457; --accent-ink: #ffffff; --danger: #a1232b; --ok-wash: #e3f1ec;
    font-family: ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --ink: #e9efed; --muted: #a9b8b3; --line: #2c3b44; --paper: #13202a; --wash: #0e1922;
      --accent: #82cbb9; --accent-ink: #0e1922; --danger: #ff9b9b; --ok-wash: #173a33;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--wash); color: var(--ink); line-height: 1.55; }
  a { color: var(--accent); }
  .top { display: flex; align-items: center; gap: .6rem; padding: 1rem 1.25rem;
    border-bottom: 1px solid var(--line); background: var(--paper); }
  .brand { display: inline-flex; align-items: center; gap: .6rem; color: var(--ink);
    text-decoration: none; font: 600 1.15rem/1 Georgia, 'Century Schoolbook', serif;
    letter-spacing: -.01em; }
  .brand svg { width: 28px; height: 28px; }
  .top .spacer { flex: 1; }
  main { max-width: 40rem; margin: 2rem auto 4rem; padding: 0 1rem; }
  main.narrow { max-width: 26rem; }
  h1 { font: 600 1.7rem/1.2 Georgia, 'Century Schoolbook', serif; margin: 0 0 1.25rem; }
  h2 { font-size: 1.1rem; margin: 0; }
  .card { background: var(--paper); border: 1px solid var(--line); border-radius: 10px;
    padding: 1.25rem 1.4rem; margin-bottom: 1.25rem; }
  .card > header { display: flex; align-items: center; gap: .75rem; margin-bottom: .6rem; }
  .badge { font-size: .8rem; font-weight: 600; padding: .15rem .55rem; border-radius: 999px;
    border: 1px solid var(--line); color: var(--muted); }
  .badge.on { background: var(--ok-wash); color: var(--accent); border-color: transparent; }
  label { display: block; margin-top: 1rem; font-weight: 600; }
  input { width: 100%; padding: .6rem .7rem; font-size: 1rem; border: 1px solid var(--line);
    border-radius: 6px; background: var(--paper); color: var(--ink); }
  input:focus-visible, button:focus-visible, a:focus-visible {
    outline: 3px solid var(--accent); outline-offset: 2px; }
  button { margin-top: 1rem; padding: .6rem 1.1rem; font-size: 1rem; cursor: pointer;
    border-radius: 6px; border: 1px solid var(--accent); background: var(--accent);
    color: var(--accent-ink); font-weight: 600; }
  button.secondary { background: transparent; color: var(--accent); }
  button.danger { background: transparent; color: var(--danger); border-color: var(--danger); }
  button.link { border: 0; background: none; color: var(--accent); padding: 0; margin: 0;
    font-weight: 600; text-decoration: underline; }
  .hint, .muted { color: var(--muted); font-size: .92rem; }
  [role=alert] { color: var(--danger); margin-top: .75rem; }
  [role=alert]:empty { display: none; }
  table { border-collapse: collapse; width: 100%; margin-top: .5rem; font-size: .95rem; }
  caption { text-align: left; font-weight: 600; padding-bottom: .25rem; }
  td, th { border-bottom: 1px solid var(--line); padding: .45rem .3rem; text-align: left;
    vertical-align: top; }
  code { font-size: .9em; overflow-wrap: anywhere; }
  ol.steps { padding-left: 1.2rem; }
  ol.steps > li { margin: .9rem 0; }
  .qr { width: 180px; height: 180px; padding: 8px; background: #fff; border-radius: 6px;
    border: 1px solid var(--line); }
  .qr svg { width: 100%; height: 100%; display: block; }
  .codes { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .3rem 1rem;
    font: 1rem ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--wash);
    padding: .8rem 1rem; border-radius: 6px; list-style: none; margin: .5rem 0; }
  .row { display: flex; flex-wrap: wrap; gap: .6rem; align-items: center; }
  .row button { margin-top: .6rem; }
  [hidden] { display: none !important; }
`;

/** The mark: a sheet of paper with a seal on it (apps/marketing Wordmark.tsx). */
export const MARK = `<svg viewBox="0 0 32 32" aria-hidden="true" focusable="false">
<path d="M6.5 3.5h13l6 6v19h-19z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>
<path d="M19.5 3.5v6h6" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>
<circle cx="22" cy="23" r="7" fill="var(--accent)"/>
<path d="m18.8 23 2.2 2.2 4.2-4.4" fill="none" stroke="var(--accent-ink)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

/** The bar across the top of every hosted page; `extra` goes on the right. */
export const topBar = (extra = ''): string =>
  `<header class="top"><a class="brand" href="/account">${MARK}<span>Make PDF Accessible</span></a><span class="spacer"></span>${extra}</header>`;
