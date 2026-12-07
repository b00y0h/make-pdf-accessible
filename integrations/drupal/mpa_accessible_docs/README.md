# Make PDF Accessible for Drupal

Drupal 10.3+ and 11. Sends PDF media to Make PDF Accessible with the site's connector key and publishes the result back where visitors find it, the same way the WordPress plugin does (Integrations PRD, feature 2).

## Set up

1. Put the module in `modules/custom/mpa_accessible_docs` (or require `makepdfaccessible/mpa_accessible_docs` with Composer) and enable it.
2. In the Make PDF Accessible dashboard, add this site as a Drupal connector (`POST /v1/connectors` with `kind: drupal`). It shows a connector key once.
3. At **Configuration → Media → Make PDF Accessible**, paste the key. You can also keep it in the [Key](https://www.drupal.org/project/key) module, or in `settings.php` as `$config['mpa_accessible_docs.settings']['connector_key']`, so it stays out of exported configuration. Then choose what happens when a PDF is ready.

## What it does

- **Make accessible** is an action on media (the Media overview's bulk form lists it). It sends the file to `POST /v1/jobs`, with profile `pdf_ua1_standard` to replace the PDF or `html_first` to make a page.
- A job finishes through the signed `job.completed` webhook at `/mpa-accessible-docs/webhook`, once a signing secret is set. Its `X-MPA-Signature` must verify and be under five minutes old. Cron also checks running jobs (queue `mpa_accessible_docs_poll`).
- **Replace the PDF:** the tagged PDF is written over the media's file, so its address doesn't change. The original is kept beside it as `<name>-original.pdf`.
- **Make a page:** the HTML version becomes a node of the content type you choose, with a link to the original first. When the node is published and **Redirect** is on, the old file is removed (the media now points at the kept original) and its address answers a 301 to the node. This uses a Redirect module entity when that module is on, and the module's own 404 handler either way.
- Each publish-back is recorded with `POST /v1/publications`. The service then checks it from outside and tells webhook receivers `publication.verified`.

State is kept in the key-value store (collection `mpa_accessible_docs`): per media item its job, status and page, plus the map of redirected paths.

## Tests

`tests/src/Unit` (signature, helpers) and `tests/src/Kernel` (the whole flow against a fake API) run in CI inside Drupal 11 and 10.3 (`.github/workflows/drupal-module.yml`):

```bash
SIMPLETEST_DB=sqlite://localhost//tmp/test.sqlite vendor/bin/phpunit -c web/core web/modules/custom/mpa_accessible_docs
```
