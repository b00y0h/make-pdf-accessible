"""A generated fixture site served on 127.0.0.1 (Inventory Spec 2 acceptance 1).

200 HTML pages and 50 unique PDFs:

- 44 linked PDFs at /files/docN.pdf (doc10 encrypted, doc11 scanned, doc12 a
  form, doc13 tagged), one also linked with a tracking parameter;
- 3 served from query-string URLs (/download?id=44..46);
- 3 orphans (doc47..49) listed only in the sitemap;
- 2 duplicates (/files/copy-of-doc1.pdf, /files/copy-of-doc2.pdf) with the
  same bytes as doc1 and doc2;
- /private/secret.pdf, linked but disallowed by robots.txt;
- one PDF on another host, linked but never fetched.
"""

from __future__ import annotations

import io
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

import pikepdf

PAGES = 200
LINKED = 44
EXTERNAL = "https://external.example.org/annual-report.pdf"


# What the fixture server sends as every PDF's Last-Modified header.
LAST_MODIFIED = "Tue, 03 Mar 2026 14:05:00 GMT"


def make_pdf(
    label: str,
    *,
    pages: int = 1,
    text: bool = True,
    form: bool = False,
    tagged: bool = False,
    password: str | None = None,
) -> bytes:
    pdf = pikepdf.new()
    for _ in range(pages):
        resources = pikepdf.Dictionary()
        content = b""
        if text:
            font = pdf.make_indirect(
                pikepdf.Dictionary(
                    Type=pikepdf.Name.Font,
                    Subtype=pikepdf.Name.Type1,
                    BaseFont=pikepdf.Name.Helvetica,
                )
            )
            resources = pikepdf.Dictionary(Font=pikepdf.Dictionary(F1=font))
            content = f"BT /F1 12 Tf 72 720 Td ({label}) Tj ET".encode()
        else:
            image = pikepdf.Stream(pdf, b"\x80" * 64)
            image.Type = pikepdf.Name.XObject
            image.Subtype = pikepdf.Name.Image
            image.Width, image.Height = 8, 8
            image.ColorSpace = pikepdf.Name.DeviceGray
            image.BitsPerComponent = 8
            resources = pikepdf.Dictionary(XObject=pikepdf.Dictionary(Im1=image))
            content = f"q 100 0 0 100 72 600 cm /Im1 Do Q % {label}".encode()
        page = pikepdf.Page(
            pikepdf.Dictionary(
                Type=pikepdf.Name.Page,
                MediaBox=[0, 0, 612, 792],
                Resources=resources,
                Contents=pdf.make_stream(content),
            )
        )
        pdf.pages.append(page)
    pdf.docinfo["/Title"] = label
    if form:
        field_ = pdf.make_indirect(
            pikepdf.Dictionary(FT=pikepdf.Name.Tx, T="name", Rect=[72, 600, 300, 620])
        )
        pdf.Root.AcroForm = pikepdf.Dictionary(Fields=[field_])
    if tagged:
        pdf.Root.MarkInfo = pikepdf.Dictionary(Marked=True)
        pdf.Root.StructTreeRoot = pdf.make_indirect(
            pikepdf.Dictionary(Type=pikepdf.Name.StructTreeRoot, K=[])
        )
        pdf.Root.Lang = "en-US"
    out = io.BytesIO()
    if password:
        pdf.save(out, encryption=pikepdf.Encryption(user=password, owner=password))
    else:
        pdf.save(out)
    return out.getvalue()


@dataclass
class Site:
    files: dict[str, tuple[str, bytes]] = field(default_factory=dict)
    requests: list[tuple[str, str]] = field(default_factory=list)  # (path, agent)
    base: str = ""
    robots: str = "User-agent: *\nDisallow: /private/\n"
    #: Seconds each answer waits, to keep a crawl running long enough to restart it.
    delay: float = 0.0

    def pdf_bytes(self, n: int) -> bytes:
        return make_pdf(
            f"Document {n}",
            pages=1 + n % 4,
            text=n != 11,
            form=n == 12,
            tagged=n == 13,
            password="secret" if n == 10 else None,
        )


def build_site() -> Site:
    site = Site()
    pdfs = {n: site.pdf_bytes(n) for n in range(50)}

    def html(body: str) -> tuple[str, bytes]:
        return (
            "text/html; charset=utf-8",
            f"<!doctype html><html><body>{body}</body></html>".encode(),
        )

    links = [f'<a href="/pages/p{i}.html">Page {i}</a>' for i in range(PAGES)]
    site.files["/"] = html("<h1>Home</h1>" + "".join(links))
    for i in range(PAGES):
        body = [f"<h1>Page {i}</h1>", '<a href="/">Home</a>']
        n = i % 50
        if i < 100:
            if n < LINKED:
                body.append(f'<a href="/files/doc{n}.pdf">Document {n}</a>')
            elif n < 47:
                body.append(f'<a href="/download?id={n}">Download {n}</a>')
        if i == 5:
            body.append('<a href="/files/doc3.pdf?utm_source=newsletter#top">Again</a>')
            body.append('<a href="/files/copy-of-doc1.pdf">Copy 1</a>')
            body.append('<a href="/files/copy-of-doc2.pdf">Copy 2</a>')
            body.append('<a href="/private/secret.pdf">Secret</a>')
            body.append(f'<a href="{EXTERNAL}">Partner report</a>')
            body.append('<a href="mailto:x@example.edu">Mail</a>')
        site.files[f"/pages/p{i}.html"] = html("".join(body))
    for n in range(50):
        if n < LINKED or n >= 47:
            site.files[f"/files/doc{n}.pdf"] = ("application/pdf", pdfs[n])
        else:
            site.files[f"/download?id={n}"] = ("application/octet-stream", pdfs[n])
    site.files["/files/copy-of-doc1.pdf"] = ("application/pdf", pdfs[1])
    site.files["/files/copy-of-doc2.pdf"] = ("application/pdf", pdfs[2])
    site.files["/private/secret.pdf"] = ("application/pdf", make_pdf("Secret"))
    return site


def _sitemap(site: Site) -> bytes:
    urls = [f"{site.base}/", f"{site.base}/pages/p0.html"] + [
        f"{site.base}/files/doc{n}.pdf" for n in (47, 48, 49, 0)
    ]
    body = "".join(f"<url><loc>{u}</loc></url>" for u in urls)
    return (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
        f"{body}</urlset>"
    ).encode()


@contextmanager
def serve(site: Site) -> Iterator[Site]:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args: object) -> None:
            pass

        def do_GET(self) -> None:  # noqa: N802
            site.requests.append((self.path, self.headers.get("User-Agent", "")))
            if site.delay:
                time.sleep(site.delay)
            parts = urlsplit(self.path)
            key = parts.path
            if parts.query and key == "/download":
                ident = parse_qs(parts.query).get("id", [""])[0]
                key = f"/download?id={ident}"
            if key == "/robots.txt":
                self._send(200, "text/plain", site.robots.encode())
            elif key == "/sitemap.xml":
                self._send(200, "application/xml", _sitemap(site))
            elif key in site.files:
                ctype, data = site.files[key]
                self._send(200, ctype, data)
            else:
                self._send(404, "text/plain", b"not found")

        def _send(self, code: int, ctype: str, data: bytes) -> None:
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            if ctype == "application/pdf":
                self.send_header("Last-Modified", LAST_MODIFIED)
            self.end_headers()
            self.wfile.write(data)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    site.base = f"http://127.0.0.1:{server.server_address[1]}"
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield site
    finally:
        server.shutdown()
        server.server_close()
