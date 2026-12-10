# mpa-crawler

The website crawler for the document inventory (`docs/INVENTORY-TRIAGE-SPECS.md`, Spec 2). It finds every PDF a site publishes, probes each one, and writes `inventory_items` and `inventory_links` for the triage rules (`services/triage`).

| Module                  | What it does                                                                                                                                                                                   |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mpa_crawler.canonical` | Canonical URLs: scheme and host case, default ports, `//`, trailing slashes, tracking parameters (`utm_*`, `fbclid`, `gclid`...)                                                               |
| `mpa_crawler.robots`    | robots.txt for `MakePDFAccessibleBot` (RFC 9309 matching, `Crawl-delay`, `Sitemap`)                                                                                                            |
| `mpa_crawler.extract`   | Links from `href`, `src`, `data` and `data-*` attributes; sitemaps and sitemap indexes (gzip, no DTDs)                                                                                         |
| `mpa_crawler.probe`     | The WordPress analyzer's checks with pikepdf: pages, tags, text layer, title, language, form fields, encryption, PDF/UA claim; the first pages' text (pdfium) for the document-type classifier |
| `mpa_crawler.crawler`   | The crawl: breadth first, 4 requests a second per host at most, backoff on 429 and 503, external PDFs listed and never fetched                                                                 |
| `mpa_crawler.pgsink`    | The Postgres frontier and sink, and `run_batch`, which runs one batch of a crawl as its tenant and updates the `crawls` row                                                                    |
| `mpa_crawler.server`    | The `crawler` Container's HTTP server: `POST /crawl-batch`, and `POST /triage-batch`, which runs the triage rules over the crawl's site                                                        |
| `mpa_crawler.cli`       | `mpa-crawl https://site --max-pages 500` prints a report and stores nothing; `mpa-crawl --tenant T --crawl C` runs a queued crawl                                                              |

## Behaviour

- **Politeness.** The crawler sends the user agent `MakePDFAccessibleBot/1.0 (+https://makepdfaccessible.com/bot)` and obeys robots.txt. If robots.txt returns a 5xx error, the crawler skips that host. It never goes faster than 4 requests a second per host, or the site's `Crawl-delay` when that is slower. On a 429 or 503 it honours `Retry-After` and backs off exponentially.
- **Duplicates.** A crawl merges files with the same SHA-256 into the row of the first URL it found, and keeps the other URLs in `alternate_urls`. It fetches each PDF in full (up to 50 MB) because the hash needs every byte. So it doesn't use byte ranges, unlike the spec's first draft.
- **Orphans.** A PDF found only through the sitemap has no rows in `inventory_links`, so triage sees `inbound_page_count = 0`.
- **External PDFs.** A PDF on another host gets a row with `source_flags = {crawler, external}`, but the crawler never fetches it.
- **Batches and cancel.** All state lives in Postgres, so any Container instance can run the next batch. Setting `crawls.status = 'cancelled'` stops a crawl between batches. The last batch marks items this crawl didn't see as removed, and counts new, changed and removed documents.
- **Private networks.** Every request, redirects included, must go to a host whose addresses are all public, so a site cannot point the crawler at internal services such as a cloud metadata endpoint. `MPA_CRAWLER_ALLOW_PRIVATE=1` turns this off for local runs and the tests. Bodies are read up to 50 MB (5 MB for pages, 512 KB for robots.txt) and the rest is never downloaded.
- **Plan caps.** The `crawl` Workflow passes the plan's cap as `max_pages`: free 1,000 fetches, Team 20,000, Campus 250,000. A lower `max_pages` on the site still wins. A crawl that stops at its cap has not seen the whole site, so it marks nothing removed.
- **Triage.** After a crawl completes, the `crawl` Workflow calls `/triage-batch` a page of items at a time (`mpa_triage.store`). An item whose newest decision came from staff keeps it, and an item whose rules result hasn't changed gets no new row.
- **Settings.** `sites.crawl_config` accepts `sitemap_urls`, `include` and `exclude` (regular expressions), `max_depth`, `max_pages` (the plan cap), `max_pdf_bytes` and `rps` (at most 4).

## Develop

```bash
make db-up          # local Postgres, for the batch tests
make test-crawler
```

Each PDF also gets its server's `Last-Modified` time (`inventory_items.last_modified`, which the triage rules compare with the compliance date) and a document type from the triage classifier (`TRIAGE_CLASSIFIER`: `keyword` by default, `bedrock` or `off`; `document_class`). A file whose bytes already have a type is not classified again.
