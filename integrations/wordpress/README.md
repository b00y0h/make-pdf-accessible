# Make PDF Accessible WordPress plugin

Inventories a site's PDFs for accessibility, serves a Markdown version of published posts and pages to AI agents, and publishes accessible versions of PDFs back into the site: the tagged PDF in place of the original, or a page made from it with a 301 from the old address.

## PDF inventory

**Media → PDF Inventory** lists every PDF in the media library and every PDF that published content links to. It checks each file on the site's own server, shows which pages link to it, and estimates the cost of fixing the ones that need work. Nothing is sent to an outside service.

### What each file is checked for

| Check         | How it's determined                                                                                                                                                                      |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tags          | The document catalog has a structure tree (`/StructTreeRoot`). This shows tags exist, not that they're correct.                                                                          |
| Text layer    | The file uses at least one font. Files with images and no fonts are reported as "No text layer (likely scanned)".                                                                        |
| Pages         | The page tree's `/Count`.                                                                                                                                                                |
| Title         | The document info title, or `dc:title` in XMP metadata. Bookmark titles don't count.                                                                                                     |
| Language      | The catalog's `/Lang`.                                                                                                                                                                   |
| Fillable form | Form fields (`/FT`) are present.                                                                                                                                                         |
| Encrypted     | The trailer has `/Encrypt`. When encryption hides the catalog, the file is reported as "Encrypted, couldn't check"; fields hidden by encryption are reported as unknown, not as missing. |
| PDF/UA claim  | `pdfuaid:part` in XMP metadata.                                                                                                                                                          |

The checker is a small parser in plain PHP (`includes/class-make-pdf-accessible-pdf-analyzer.php`). It reads the trailer to find the catalog and document info, including inside compressed object streams, and handles incremental updates. Files over 50 MB are reported as "Too large to check here".

### Links

Published posts, pages and other public post types are searched for `href`, `src` and `data` attributes ending in `.pdf`. Each link is classified as:

- **Media library:** matched to its attachment.
- **Outside the media library:** a file on this server, such as one uploaded by FTP. It is checked like any other PDF, or reported as "Linked file not found" if it doesn't exist.
- **Another site:** counted, not opened.

PDFs that no published content links to are called out separately. Under the ADA Title II rule, documents no longer in use may qualify for an exception, so archiving or removing them can cost less than fixing them.

### Scanning

- New uploads are checked automatically.
- **Scan PDFs** runs a full scan in batches through `POST /wp-json/make-pdf-accessible/v1/inventory/scan` (requires `manage_options`), so large sites don't time out.
- Rescans skip files whose size and modified time haven't changed.
- **Download CSV** exports every row, with cells that start with `=`, `+`, `-` or `@` prefixed so spreadsheets don't run them as formulas.

### Cost estimate

Pages in untagged and scanned PDFs, multiplied by typical manual remediation rates of $2.50 to $12 per page. A second figure leaves out PDFs that nothing links to.

### Not covered yet

- Whether existing tags are correct (reading order, table headers, alt text).
- Links in menus, widgets and page-builder data.
- Files stored off the server by media offload plugins. They show as "Couldn't read".
- Encrypted files whose catalog is inside an encrypted object stream.

### Filters

| Filter                                     | Purpose                                                             |
| ------------------------------------------ | ------------------------------------------------------------------- |
| `make_pdf_accessible_inventory_capability` | Capability needed to view and scan. Defaults to `manage_options`.   |
| `make_pdf_accessible_inventory_max_bytes`  | Largest file that will be read. Defaults to 50 MB.                  |
| `make_pdf_accessible_inventory_rates`      | `['low' => 2.50, 'high' => 12.00]` per-page rates for the estimate. |

## Try it locally

`make wordpress` (from the repository root) starts WordPress Playground at http://127.0.0.1:9400 with this plugin, seven real PDFs from `services/pipeline/eval/corpus` in the media library, and two published pages that link to them. You're signed in as `admin` (password `password`). It needs Node.js 20.18 or later; no Docker or PHP.

Run `make local` in another terminal first. The plugin starts unconnected, pointed at the local stack, so you can try one-click connect: open Settings → Make PDF Accessible, choose **Create account and connect this site**, sign up with any e-mail and password (or **Sign in and connect** as `demo@example.com` / `demo-password-1`), and approve the site. You come back connected, with the key and a webhook endpoint saved, on the setup step.

`WP_CONNECT=key make wordpress` skips that: the script mints a connector key (`POST /v1/connectors`) and a `job.completed` webhook endpoint with the local demo key, keeps them in `scripts/local/wordpress/.state/`, and fills in the plugin settings.

To use a deployed API instead, pass its address and a connector key made in its dashboard:

```bash
MPA_API=https://<api host> MPA_CONNECTOR_KEY=mpa_conn_... make wordpress
```

A deployed API can't reach 127.0.0.1, so there is no webhook; the plugin's five-minute check of running jobs finishes them, and the service's publication check can't reach the site. Each start is a fresh site. `WP_PORT`, `WP_VERSION` and `PHP_VERSION` change the defaults.

## Connecting in one click

The settings screen (Settings → Make PDF Accessible) shows a welcome screen until the site is connected: the free scan runs on its own, and **Create account and connect this site** (or **Sign in and connect**) starts an OAuth-style handoff with PKCE:

1. `admin-post.php?action=make_pdf_accessible_connect` makes a `state` and a code verifier (kept in a transient for 20 minutes, bound to the admin), and sends the browser to `<service>/connect/wordpress` with `site_url`, `site_name`, `return_url`, `webhook_url`, `state`, `code_challenge` (S256), `mode` (signup or signin) and `email`.
2. The service signs the person in (or up) on the auth Worker, shows an approve page, and on **Approve and connect** creates the WordPress connector (or re-keys an existing one for the same address, revoking its old key) and a webhook endpoint for `webhook_url`. It redirects to `return_url` with a one-time `code` (sealed, valid five minutes) and the `state`.
3. `admin-post.php?action=make_pdf_accessible_connect_return` checks the state and trades the code and verifier at `POST /v1/connect/token` for the connector key, webhook secret, account e-mail and plan, saves them, and opens the setup step (publish policy, uploads, the most-linked PDFs that fit in the free pages).

Once connected, the screen is the connected home: plan, inventory counts, recent PDFs, settings, and connection details with **Reconnect** and **Disconnect this site** (`POST /v1/connectors/me/revoke`). **Change** (or `?view=advanced`) opens every setting, including entering a connector key by hand.

## Publishing accessible versions back

The plugin sends a PDF to Make PDF Accessible with the site's **connector key** (add the site as a WordPress connector in the dashboard: `POST /v1/connectors`), then puts the result where visitors find it.

- **Make accessible** is a button on a PDF's edit screen and in the Media Library's **Accessibility** column, which also shows each job's status. Selecting files in the list or the grid (Bulk select) shows a **Make N selected PDFs accessible** button, and it is also in Bulk actions. The first ten selected are sent at once; any more wait for WP-Cron. **PDFs** in the type filter lists only PDFs. **Auto-Process PDFs** sends new uploads. Each sends the file to `POST /v1/jobs`, with profile `pdf_ua1_standard` to replace the PDF, or `html_first` to make a page, and stores the job and document ids on the attachment.
- A job finishes through the signed `job.completed` webhook at `/wp-json/make-pdf-accessible/v1/webhook` once a signing secret is set; requests whose `X-MPA-Signature` doesn't verify, or is over five minutes old, get 401. A five-minute WP-Cron check of running jobs covers sites without a webhook.
- **Replace the PDF:** the tagged PDF is written over the attachment's file, so its address stays the same. The original is kept beside it as `<name>-original.pdf`.
- **Make a page (draft or published):** the HTML version becomes a page whose first paragraph links the original PDF as a download. When the page is published and **Redirect** is on, the old PDF file is removed (the attachment now points at the kept original), and WordPress answers its address with a 301 to the page. The redirect map is the `make_pdf_accessible_redirects` option.
- Each publish-back is recorded with `POST /v1/publications`, and the service checks it from outside: the replaced file must match the tagged PDF, and the old address must give a 301 to a live page.

Not covered yet: replacing a PDF stored off the server by a media offload plugin, and redirects through the Redirection plugin's API.

## Markdown for AI agents

AI agents read Markdown more reliably than full web pages, which carry navigation, scripts and styling. The plugin gives every published post and page a Markdown version. Visitors always see the normal page.

| Request                                         | Response                                                                                                               |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `GET /admissions/` from a browser               | The normal HTML page, plus `<link rel="alternate" type="text/markdown">`, a matching `Link` header, and `Vary: Accept` |
| `GET /admissions.md`                            | Markdown (`text/markdown`), with a `Link: rel="canonical"` header pointing at the HTML page                            |
| `GET /admissions/` with `Accept: text/markdown` | Markdown, marked `Cache-Control: no-store, private` so shared caches don't store it under the HTML address             |
| `GET /index.md`                                 | The static front page, when one is set                                                                                 |
| `GET /?page_id=5&make_pdf_accessible_md=1`      | Markdown, for sites without pretty permalinks                                                                          |

`text/markdown` must appear in the `Accept` header with a higher q-value than `text/html`, or the same q-value and listed first. Browsers never send it, so they always get HTML.

### What gets served

- Only published posts, pages and other public post types. Attachments are excluded.
- Never drafts, private posts, previews or password-protected posts. Their `.md` addresses return 404.
- The content is the same HTML the page shows, after blocks and shortcodes render, converted to Markdown. It starts with front matter (`title`, `url`, `last_modified`, `language`) and the title as a heading.

The converter follows screen reader semantics: it drops `aria-hidden` and `hidden` content and decorative images (`alt=""`), and keeps screen-reader-only text. Relative links and image addresses become absolute.

### Caching

Full-page caches and CDNs that key only on the URL may hand agents the cached HTML at the normal address. The `.md` addresses always work. The plugin defines `DONOTCACHEPAGE` on Markdown responses so page-cache plugins don't store Markdown in place of HTML.

### Settings

**Settings → Make PDF Accessible → Markdown for AI agents** turns the feature on or off. It is on by default.

### Filters

| Filter                                          | Purpose                                                                               |
| ----------------------------------------------- | ------------------------------------------------------------------------------------- |
| `make_pdf_accessible_markdown_post_types`       | Post types that get a Markdown version. Defaults to public types except `attachment`. |
| `make_pdf_accessible_markdown_enabled_for_post` | Return `false` to exclude a specific post.                                            |
| `make_pdf_accessible_markdown_source_html`      | Replace the HTML that gets converted, for example with a converted PDF.               |
| `make_pdf_accessible_markdown_output`           | Change the final Markdown.                                                            |

## PDF processing

When **Auto-Process PDFs** is on and an API key is set, uploaded PDFs are sent to the Make PDF Accessible API.

Known issues, not yet fixed:

- The upload goes to `/v1/documents/client/upload`, but the API route is `/v1/client/upload`.
- The returned document ID is never saved on the attachment, so the completion webhook can't update its status.
- The webhook doesn't verify a signature.

Status and error messages go to the `make_pdf_accessible_log` action (message as the first argument) instead of the PHP error log, so a logging plugin can pick them up.

## Tests

### Unit tests

Plain PHP, no WordPress needed:

```bash
php integrations/wordpress/tests/markdown-test.php       # Markdown converter and Accept header logic
php integrations/wordpress/tests/pdf-inventory-test.php  # PDF checker, link extraction, CSV safety
```

### End-to-end tests

`tests/e2e` runs the plugin in a real WordPress, with no Docker, database or manual setup. [WordPress Playground](https://wordpress.github.io/wordpress-playground/developers/local-development/wp-playground-cli) runs WordPress and PHP (compiled to WebAssembly) inside Node, and [Playwright](https://playwright.dev) drives it. Each run starts a fresh site from `fixtures/blueprint.json`, which activates the plugin and seeds test content (`fixtures/seed.php`): pages in each publishing state, PDFs that are tagged, untagged, scanned, encrypted and linked in different ways, and a subscriber account.

Needs Node 20.18 or newer.

```bash
cd integrations/wordpress/tests/e2e
npm ci
npx playwright install chromium   # once

npm test                                  # latest WordPress, PHP 8.3 (about 2 minutes)
WP_VERSION=6.5 PHP_VERSION=7.4 npm test   # a specific combination
npm run matrix                            # every required combination in matrix.json, 3 at a time
npm run matrix -- --all                   # also the experimental ones (nightly WordPress, newest PHP)
npm run matrix -- 7.1:8.3 6.8:8.1         # chosen combinations
```

The specs cover Markdown responses and headers, which content is never served, the inventory scan, summary and CSV export, the admin screens in a browser, and an automated WCAG 2.2 A and AA check (axe) of the plugin's admin screens.

While developing, `npm run wp` keeps a seeded site running at http://127.0.0.1:9400 (log in as `admin` / `password`). `npm test` reuses it instead of starting its own, which skips the startup.

**Offline.** Playground downloads WordPress from wordpress.org. Where that's blocked, `npm run fetch-wordpress` clones each version in `matrix.json` from the official GitHub mirror into `.cache/wordpress`. Then run with `WP_SOURCES_DIR=.cache/wordpress npm test` (or `npm run matrix`).

### Which versions are tested

`tests/e2e/matrix.json` lists the WordPress and PHP combinations. Keep its oldest WordPress and lowest PHP in line with `Requires at least` and `Requires PHP` in `readme.txt`. When a new WordPress major version ships, add it to the matrix and raise `Tested up to` in `readme.txt` (the release check enforces this).

### CI

`.github/workflows/wordpress-plugin.yml` runs on every pull request that touches the plugin (through `required-checks.yml`, so a failure blocks the merge), on pushes to `main`, weekly to catch breakage from new WordPress releases, and before every release:

- Unit tests and a syntax check on PHP 7.4 through 8.5.
- End-to-end tests for every combination in `matrix.json`, in parallel. Experimental combinations report failures without failing the run.
- [Plugin Check](https://github.com/WordPress/plugin-check-action), the same checks WordPress.org's reviewers run, on the plugin as it ships. Warnings fail the run as well as errors.
- `bin/check-guidelines.sh --online`, for the [detailed plugin guidelines](https://developer.wordpress.org/plugins/wordpress-org/detailed-plugin-guidelines/) Plugin Check doesn't test: the readme links the source code (4); every host the code names is in the readme, whose External services section links terms and a privacy policy that answer 200 (6, 7); no remote scripts or styles, iframes or `eval` (8); no compliance promises from the marketing site's banned phrases (9); no "powered by" credits (10); at most 5 tags and a short description of 150 characters or fewer (12); no copies of WordPress's own libraries (13). Run it locally after `bin/build.sh`.
- The release metadata check below.

Things no script checks, to review by hand when a change touches them: notices stay on the plugin's own screens or the Plugins screen and can be turned off (11); nothing contacts the service before the site is connected (7); a new external call is added to the readme's External services list (6, 7); the plugin's name keeps its brand first (17).

## Releasing to WordPress.org

`bin/build.sh` builds the plugin as it ships (`dist/make-pdf-accessible/` and `dist/make-pdf-accessible.zip`), leaving out what `.distignore` lists: tests, build scripts and this README. The directory listing comes from `readme.txt`.

### One-time setup

1. **Create a WordPress.org account for the business**, with an email address at makepdfaccessible.com. WordPress.org only accepts a plugin named after a brand from an account that represents the brand, and checks the email domain. Each person who commits code also needs their own account.
2. **Finish `readme.txt`.** Replace `REPLACE-WITH-WPORG-USERNAME` under Contributors with the business account's username (add your personal username too, comma separated). Make sure https://makepdfaccessible.com/terms and https://makepdfaccessible.com/privacy exist, since the External services section links to them.
3. **Submit the plugin** from the business account. Upload `dist/make-pdf-accessible.zip` at https://wordpress.org/plugins/developers/add/. The first version is reviewed by hand, which can take a few weeks. The requested slug is `make-pdf-accessible`, matching the text domain. If the review team assigns a different slug, update `SLUG` in `bin/build.sh` and `.github/workflows/wordpress-plugin-release.yml`, the Plugin Check `slug` and `build-dir` in `.github/workflows/wordpress-plugin.yml`, and the text domain.
4. **Add repository secrets** once the plugin is approved: `SVN_USERNAME` (the business account's username) and `SVN_PASSWORD` (the SVN password set under Account & Security on the WordPress.org profile, not the login password).
5. **Create a `wordpress-org` environment** under Settings → Environments, with required reviewers, so every deploy waits for approval.
6. Optionally, put listing images in `.wordpress-org/` (`banner-772x250.png`, `banner-1544x500.png`, `icon-128x128.png`, `icon-256x256.png`, `screenshot-1.png`...). They're published to the SVN `assets` directory.

### Each release

1. Update the version in three places: the `Version:` header and `MAKE_PDF_ACCESSIBLE_VERSION` in `make-pdf-accessible.php`, and `Stable tag` in `readme.txt`. Add a Changelog entry to `readme.txt` (and an Upgrade Notice if useful).
2. Run `bin/check-release.sh 1.2.1` to confirm everything agrees, then merge.
3. Tag the merged commit and push the tag:

   ```bash
   git tag wordpress-plugin-v1.2.1
   git push origin wordpress-plugin-v1.2.1
   ```

`.github/workflows/wordpress-plugin-release.yml` then checks the version against the tag, runs the full test suite, waits for approval on the `wordpress-org` environment, commits to WordPress.org SVN (`trunk` plus `tags/1.2.1`), and creates a GitHub release with the zip. The `wordpress-plugin-v` prefix keeps these tags apart from the platform's `v*` releases.

To rehearse, run the workflow manually (Actions → WordPress Plugin Release → Run workflow) with **Dry run** on. It stages the release in a checkout of the SVN repository and stops before committing. It needs the secrets and an approved slug.
