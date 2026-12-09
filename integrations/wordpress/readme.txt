=== Make PDF Accessible ===
Contributors: b00y0h
Tags: accessibility, pdf, wcag, ada, markdown
Requires at least: 6.5
Tested up to: 7.2
Requires PHP: 7.4
Stable tag: 1.4.0
License: GPLv2 or later
License URI: https://www.gnu.org/licenses/gpl-2.0.html

Find the PDFs on your site that need accessibility work, make them accessible, and serve Markdown versions of your pages to AI agents.

== Description ==

= PDF inventory =

Media → PDF Inventory lists every PDF in your media library and every PDF your published content links to, and checks each one on your own server. Nothing is sent anywhere.

For each PDF it reports:

* Whether it has accessibility tags.
* Whether it has a text layer, or is likely a scan that needs OCR.
* Page count, document title, language, fillable form fields and encryption.
* Which published pages link to it.

It also finds PDFs linked from your content that live outside the media library, reports broken PDF links, and estimates the cost of remediating the PDFs that need work. PDFs that nothing links to are called out separately: archiving documents that are no longer in use can cost less than fixing them.

Export everything as a CSV.

= Make PDFs accessible (optional, needs an account) =

Connect the site in one click from Settings → Make PDF Accessible: create a free account or sign in, approve the site, and you're back in WordPress with the connector key and webhook set up for you. Then select **Make accessible** on any PDF in the Media Library, one at a time or in bulk, or turn on Auto-Process PDFs for new uploads. When the accessible version is ready, the plugin either:

* replaces the PDF with its tagged version at the same address, keeping the original beside it, or
* makes a page from it (as a draft for you to review, or published) that links the original as a download. Once that page is published, the PDF's old address sends visitors to it with a 301 redirect.

This part uses the Make PDF Accessible service, which is a paid service. See External services below for what is sent. The inventory and Markdown features work without an account.

= Markdown for AI agents =

AI agents read Markdown more reliably than full web pages. Every published post and page gets a Markdown version:

* Add `.md` to any address, for example `/about.md`.
* Agents that send `Accept: text/markdown` get Markdown from the normal address.
* Pages advertise their Markdown version with a `<link rel="alternate">` tag.

Visitors always see the normal page. Drafts, private and password-protected posts are never served.

== Installation ==

1. Install and activate the plugin.
2. Go to Media → PDF Inventory and select Scan PDFs.
3. Optional: to make PDFs accessible, open Settings → Make PDF Accessible and choose Create account and connect this site (or Sign in and connect). Approve the site, then choose what happens when a PDF is ready and which PDFs to start with.
4. Optional: adjust Markdown settings on the same page.

== Frequently Asked Questions ==

= Does the inventory send my files anywhere? =

No. Every check runs on your server.

= What does "Tagged" mean? =

The PDF has an accessibility structure (tags). The inventory doesn't check whether the tags are correct, for example reading order or table headers.

= Why are some PDFs "Encrypted, couldn't check"? =

Some encrypted PDFs hide the parts the inventory reads. Open them in a PDF editor to check them.

= Does serving Markdown affect search engines? =

Markdown responses point search engines to the HTML page as the canonical version.

= Where is the source code? =

Everything the plugin runs is in this download, unminified. Its development repository, with the tests and build scripts, is at https://github.com/b00y0h/make-pdf-accessible/tree/main/integrations/wordpress.

== External services ==

This plugin connects to the Make PDF Accessible API (https://app.makepdfaccessible.com, or another address you enter under Settings → Make PDF Accessible) to make PDFs accessible. It connects only after you choose Connect on the plugin's settings page (or enter a connector key by hand). Until then, nothing is sent.

What is sent, and when:

* When you choose Connect: your browser goes to the service's connect page (https://app.makepdfaccessible.com/connect/wordpress) with this site's name and address, its webhook address, the admin email you entered, and a one-time challenge. After you approve, the plugin trades the one-time code it gets back for the site's connector key and webhook secret.
* When you select Make accessible on a PDF, or upload a PDF with Auto-Process PDFs turned on: the PDF file itself and its file name, so the service can make an accessible version of it.
* While that PDF is being processed: the job's ID, to check whether it has finished (every five minutes, until it does), and a request to download the result.
* When the result is published on your site: the address of the replaced PDF or of the new page, and the PDF's old address if it now redirects, so the service can confirm the change is live.
* When you open the plugin's settings page: a check that your connector key works and which plan the account is on, at most every five minutes.
* When you choose Disconnect this site: a request that revokes the site's key.

Every request carries your connector key and the plugin's version. Once a webhook signing secret is set (connecting sets one up), the service also calls your site's webhook address (/wp-json/make-pdf-accessible/v1/webhook) when a job finishes; the plugin ignores any call without a valid signature.

The service is provided by Make PDF Accessible:

* Website: https://makepdfaccessible.com/
* Terms of service: https://makepdfaccessible.com/terms/
* Privacy policy: https://makepdfaccessible.com/privacy/

The PDF inventory and Markdown features don't use any external service.

== Screenshots ==

1. The PDF Inventory: a summary, the estimated cost to fix, and every PDF with its status and the pages that link to it.

== Changelog ==

= 1.4.0 =
* New: connect in one click. Create an account or sign in, approve the site, and the connector key and webhook are set up for you. Nothing to copy or paste.
* New: a welcome screen that runs the free PDF scan on its own and shows the most-linked PDFs that need work, a short setup step (what happens when a PDF is ready, uploads, the first PDFs to fix), and a home screen with your plan, inventory and recent PDFs.
* New: Disconnect this site revokes its key. A "Finish setup" reminder on the Plugins screen, which you can put off for a day or turn off for good.

= 1.3.0 =
* New: "Make accessible" on any PDF in the Media Library, with a connector key from your dashboard: a button on the file's screen, and one that appears when you select files in the list or grid.
* New: an Accessibility column in the Media Library list, and a "PDFs" type filter.
* New: when a PDF is ready, replace it with its accessible version at the same address, or make a page from it (draft or published) that links the original as a download.
* New: publishing that page sends visitors from the PDF's old address to it with a 301.
* New: signed webhook receiver (`X-MPA-Signature`), with a five-minute check of running jobs as a fallback.
* Fixed: uploads went to an address the service no longer has, and their results were never saved.
* Security: the connector key is only sent to the service's own address, never to a link on another host.

= 1.2.0 =
* New: PDF inventory under Media → PDF Inventory, with CSV export and a remediation cost estimate.
* Fixed: the settings form now saves.

= 1.1.0 =
* New: Markdown versions of published posts and pages for AI agents.
* Removed: public embeddings API integration.

== Upgrade Notice ==

= 1.4.0 =
Connect in one click: no more pasting connector keys.

= 1.3.0 =
Publishes accessible versions of your PDFs back into WordPress. Needs a connector key.

= 1.2.0 =
Adds the PDF inventory.
